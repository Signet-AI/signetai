import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compartmentFor } from "@signet/core";
import { initTestDbAccessor } from "../../test-support/joined-accessor";
import { DEFAULT_PIPELINE_V2, type EmbeddingConfig, type PipelineV2Config } from "../config/memory-config";
import { closeDbAccessor, getDbAccessor, type WriteDb } from "../db/owner/accessor";
import { closeDbOwner } from "../db/owner/runtime";
import { ensureEmbeddingIndexState } from "../embeddings/index/state";
import { createConcurrencyAdmission } from "../runtime/concurrency/admission";
import { startDocumentWorker } from "./document";

let directory = "";

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "signet-document-worker-"));
	await initTestDbAccessor(join(directory, "memory.db"), { agentsDir: directory });
});

afterEach(async () => {
	await closeDbAccessor();
	await closeDbOwner();
	rmSync(directory, { recursive: true, force: true });
});

const embeddingCfg: EmbeddingConfig = { provider: "none", model: "test", dimensions: 1, base_url: "" };

function workerConfig(): PipelineV2Config {
	return {
		...DEFAULT_PIPELINE_V2,
		documents: { ...DEFAULT_PIPELINE_V2.documents, workerIntervalMs: 1, chunkSize: 1_000, chunkOverlap: 0 },
	};
}

function insertDocumentJob(db: WriteDb, id: string, agentId: string, content: string, cap = 3): void {
	const now = new Date().toISOString();
	db.prepare("INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'isolated',?,?)").run(
		agentId,
		agentId,
		now,
		now,
	);
	db.prepare(`INSERT INTO documents
		(id,source_type,content_type,content_hash,title,raw_content,status,chunk_count,memory_count,agent_id,project,created_at,updated_at)
		VALUES (?,'text','text/plain',?,?,?,'queued',0,0,?,NULL,?,?)`).run(
		id,
		`${id}-hash`,
		id,
		content,
		agentId,
		now,
		now,
	);
	db.prepare(`INSERT INTO memory_jobs(id,memory_id,document_id,job_type,status,attempts,max_attempts,created_at,updated_at)
		VALUES (?,NULL,?,'document_ingest','pending',0,?,?,?)`).run(`${id}-job`, id, cap, now, now);
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (condition()) return;
		await Bun.sleep(5);
	}
	throw new Error("timed out waiting for document worker");
}

function jobStatus(id: string): unknown {
	return getDbAccessor().withReadDb((db) => db.prepare("SELECT status FROM memory_jobs WHERE id = ?").get(id)?.status);
}

describe("document worker admission", () => {
	for (const cap of [1, 2, 3]) {
		it(`terminates an existing document job at stored cap ${cap} after worker config changes`, async () => {
			const accessor = getDbAccessor();
			accessor.withWriteTx((db) => insertDocumentJob(db, "empty", "agent-empty", "", cap));
			const config = workerConfig();
			const worker = startDocumentWorker({
				accessor,
				embeddingCfg,
				fetchEmbedding: async () => null,
				pipelineCfg: { ...config, worker: { ...config.worker, maxRetries: 1 } },
			});
			try {
				await waitFor(() => jobStatus("empty-job") === "dead");
				expect(
					accessor.withReadDb((db) =>
						db.prepare("SELECT attempts, max_attempts FROM memory_jobs WHERE id = 'empty-job'").get(),
					),
				).toEqual({ attempts: cap, max_attempts: cap });
			} finally {
				await worker.stop();
			}
		});
	}

	it("inherits the stored document compartment and author on chunk evidence", async () => {
		const accessor = getDbAccessor();
		const classifiedEmbeddingCfg = {
			provider: "ollama" as const,
			model: "classified-test",
			dimensions: 3,
			base_url: "http://localhost:11434",
		};
		const userId = `usr_${crypto.randomUUID().replaceAll("-", "")}`;
		const compartment = accessor.withWriteTx((db) => {
			db.exec(
				"DROP TABLE IF EXISTS vec_embeddings; CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine)",
			);
			db.prepare("DELETE FROM embedding_index_state").run();
			ensureEmbeddingIndexState(db, classifiedEmbeddingCfg);
			db.prepare("INSERT INTO users(id,username,display_name,role) VALUES (?,'author','Author','member')").run(userId);
			insertDocumentJob(db, "authored-doc", "agent-author", "Authored chunk evidence");
			db.prepare(
				"INSERT INTO classifications(id,name,created_at,updated_at) VALUES ('cls_doc','Document','now','now')",
			).run();
			const id = compartmentFor(db, ["cls_doc"]);
			db.prepare("UPDATE documents SET author_user_id = ?, compartment_id = ? WHERE id = 'authored-doc'").run(
				userId,
				id,
			);
			return id;
		});
		const worker = startDocumentWorker({
			accessor,
			embeddingCfg: classifiedEmbeddingCfg,
			fetchEmbedding: async () => [1, 0, 0],
			pipelineCfg: workerConfig(),
		});
		try {
			await waitFor(() => jobStatus("authored-doc-job") === "completed");
			accessor.withReadDb((db) => {
				expect(
					db
						.prepare("SELECT author_user_id,agent_id,compartment_id FROM memories WHERE source_id = 'authored-doc'")
						.all(),
				).toEqual([{ author_user_id: userId, agent_id: "agent-author", compartment_id: compartment }]);
				expect(db.prepare("SELECT agent_id,compartment_id FROM embeddings").all()).toEqual([
					{ agent_id: "agent-author", compartment_id: compartment },
				]);
				expect(db.prepare("SELECT count(*) n FROM vec_embeddings").get()).toEqual({ n: 0 });
				expect(db.prepare(`SELECT count(*) n FROM vec_embeddings__c${compartment}`).get()).toEqual({ n: 1 });
			});
		} finally {
			await worker.stop();
		}
	});

	it("shares the cap across worker instances before leasing another job", async () => {
		const accessor = getDbAccessor();
		accessor.withWriteTx((db) => {
			insertDocumentJob(db, "doc-a", "agent-a", "slow");
			insertDocumentJob(db, "doc-b", "agent-b", "other");
		});
		const admission = createConcurrencyAdmission(1, { maxWaiters: 1 });
		const started: string[] = [];
		let unblock = (): void => {};
		const blocked = new Promise<number[] | null>((resolve) => {
			unblock = () => resolve(null);
		});
		const config = workerConfig();
		const makeDeps = () => ({
			accessor,
			admission,
			embeddingCfg,
			fetchEmbedding: async (content: string): Promise<number[] | null> => {
				started.push(content);
				if (content === "slow") return blocked;
				return null;
			},
			pipelineCfg: config,
		});
		const workerA = startDocumentWorker(makeDeps());
		const workerB = startDocumentWorker(makeDeps());
		try {
			await waitFor(() => started.length === 1);
			await Bun.sleep(25);
			expect(started).toEqual(["slow"]);
			expect(admission.inFlight()).toBe(1);
			expect(workerA.inFlight).toBe(1);
			expect(workerB.inFlight).toBe(1);
			expect(workerA.maxInFlight).toBe(1);
			expect(jobStatus("doc-a-job")).toBe("leased");
			expect(jobStatus("doc-b-job")).toBe("pending");
			const waitingRequest = admission.acquire("request");
			unblock();
			const release = await waitingRequest;
			if (typeof release !== "function") throw new Error("skipped worker ticks occupied the wait queue");
			release();
			await waitFor(() => jobStatus("doc-a-job") === "completed" && jobStatus("doc-b-job") === "completed");
		} finally {
			unblock();
			await Promise.all([workerA.stop(), workerB.stop()]);
		}
	});

	it("releases admission after failure so another agent's job is not starved", async () => {
		const accessor = getDbAccessor();
		accessor.withWriteTx((db) => {
			insertDocumentJob(db, "doc-fail", "agent-a", "fail");
			insertDocumentJob(db, "doc-ok", "agent-b", "ok");
		});
		const started: string[] = [];
		const worker = startDocumentWorker({
			accessor,
			admission: createConcurrencyAdmission(1),
			embeddingCfg,
			fetchEmbedding: async (content: string): Promise<number[] | null> => {
				started.push(content);
				if (content === "fail") throw new Error("provider unavailable");
				return null;
			},
			pipelineCfg: workerConfig(),
		});
		try {
			await waitFor(() => jobStatus("doc-ok-job") === "completed");
			expect(started).toContain("ok");
			expect(jobStatus("doc-fail-job")).not.toBe("leased");
		} finally {
			await worker.stop();
		}
	});
});
