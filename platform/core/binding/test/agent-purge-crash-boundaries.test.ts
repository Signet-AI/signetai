import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open } from "@signet/core-binding";
import { z } from "zod";

const now = "2026-12-28T00:00:00.000Z";
const options = { now, networkFilesystem: false };
const agentId = "crash-victim";

async function crashAfterBatch(path: string, step: string, artifact: string | null): Promise<unknown> {
	const child = Bun.spawn(
		[
			process.execPath,
			join(import.meta.dir, "fixtures", "agent-purge-boundary.ts"),
			path,
			step,
			...(artifact === null ? [] : [artifact]),
		],
		{ stdout: "pipe", stderr: "inherit" },
	);
	const stdout = child.stdout.getReader();
	try {
		const decoder = new TextDecoder();
		let output = "";
		while (!output.includes("\n")) {
			const chunk = await stdout.read();
			if (chunk.done) throw new Error(`Purge batch ${step} exited without a committed result`);
			output += decoder.decode(chunk.value, { stream: true });
		}
		return JSON.parse(output.slice(0, output.indexOf("\n")));
	} finally {
		child.kill("SIGKILL");
		await child.exited;
		await stdout.cancel();
		expect(child.signalCode).toBe("SIGKILL");
	}
}

test("an abrupt owner crash after each committed purge batch resumes the same job to completion", async () => {
	const root = mkdtempSync(join(tmpdir(), "purge-boundary-"));
	const path = join(root, "core.db");
	try {
		const seed = open(path, options);
		try {
			const db = seed.connection();
			db.prepare("INSERT INTO agents(id,name,created_at,updated_at) VALUES (?1,?1,?2,?2)").run(agentId, now);
			for (const key of ["batch-a", "batch-b", "batch-c", "batch-d"])
				db.prepare(
					"INSERT INTO session_transcripts(session_key,agent_id,content,created_at,harness) VALUES (?,?,'evidence',?,'claude-code')",
				).run(key, agentId, now);
			db.prepare(
				"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_key,session_token,updated_at,captured_at,harness) VALUES (?1,'memory/batch.md','hash','compaction','batch-a','batch-a','token',?2,?2,'claude-code')",
			).run(agentId, now);
			for (const id of ["one", "two", "three"])
				db.prepare(
					"INSERT INTO memories(id,agent_id,project,content,created_at,updated_at) VALUES (?1,?2,'same-project','fixture',?3,?3)",
				).run(id, agentId, now);
			db.prepare(
				"INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES ('peer','peer','preserve',?1,?1)",
			).run(now);
			db.prepare(
				"INSERT INTO documents(id,agent_id,source_type,created_at,updated_at) VALUES ('doc',?1,'text',?2,?2)",
			).run(agentId, now);
			db.prepare(
				"INSERT INTO session_memories(id,session_key,agent_id,memory_id,source,final_score,rank,was_injected,created_at) VALUES ('recall','session',?1,'peer','fts',1,1,1,?2)",
			).run(agentId, now);
		} finally {
			seed.close();
		}
		const phases = new Set<string>();
		let artifact: string | null = null;
		let acknowledged = false;
		let canonicalPlan = false;
		let projectionPlan = false;
		for (let step = 0; step < 40; step++) {
			const batch = await crashAfterBatch(path, step === 0 ? "begin" : String(step), artifact);
			if (artifact !== null) acknowledged = true;
			if (
				typeof batch !== "object" ||
				batch === null ||
				!("phase" in batch) ||
				typeof batch.phase !== "string" ||
				!("artifacts" in batch) ||
				!Array.isArray(batch.artifacts)
			)
				throw new Error("Invalid purge checkpoint from child");
			expect(batch).toMatchObject({ jobId: "crash-boundaries", generation: 1 });
			phases.add(batch.phase);
			artifact = null;
			if (batch.artifacts.length !== 0) {
				if (batch.phase === "transcripts") {
					const planned = z.array(z.object({ key: z.string(), kind: z.literal("transcript") })).parse(batch.artifacts);
					expect(planned).toHaveLength(1);
					const keys = planned.map(({ key }) => key);
					if (!canonicalPlan) {
						expect(keys).toEqual(["canonical:claude-code"]);
						canonicalPlan = true;
					} else {
						expect(keys[0]).toMatch(/^projection:memory_artifacts:[a-f0-9]{64}$/);
						projectionPlan = true;
					}
					artifact = JSON.stringify(keys);
				} else {
					expect(batch.artifacts).toMatchObject([{ key: "generated_head:MEMORY.md" }]);
					artifact = JSON.stringify(["generated_head:MEMORY.md"]);
				}
			}
			if (batch.phase === "complete") break;
		}
		expect([...phases]).toEqual([
			"fenced",
			"transcripts",
			"authoredEvidence",
			"sources",
			"references",
			"artifacts",
			"complete",
		]);
		expect(acknowledged).toBe(true);
		expect(canonicalPlan).toBe(true);
		expect(projectionPlan).toBe(true);
		const core = open(path, options);
		try {
			const db = core.connection();
			expect(db.prepare("SELECT id FROM memories").all()).toEqual([{ id: "peer" }]);
			for (const table of ["documents", "session_memories", "session_transcripts", "memory_artifacts"])
				expect(db.prepare(`SELECT 1 FROM ${table} WHERE agent_id=?`).get(agentId)).toBeNull();
			expect(db.prepare("SELECT status FROM org_jobs WHERE id='crash-boundaries'").get()).toEqual({
				status: "complete",
			});
		} finally {
			core.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 90_000);
