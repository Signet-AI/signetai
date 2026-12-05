import { Database } from "bun:sqlite";
import { expect, test, spyOn } from "bun:test";
import {
	findSqliteVecExtension,
	runMigrations,
	compartmentFor,
	syncEmbeddingCompartment,
	repairVectorAdmissionStepInTx,
} from "@signet/core";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { registerVectorCommands } from "./vector";
import {
	acquireSingleInstanceLock,
	releaseSingleInstanceLock,
} from "../../../../platform/daemon/src/runtime/service/single-instance-lock";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "vector-migration-org-"));
	mkdirSync(join(root, "memory"));
	const path = join(root, "memory", "memories.db");
	const db = new Database(path);
	db.exec("PRAGMA journal_mode=WAL");
	const extension = findSqliteVecExtension();
	if (!extension) throw new Error("sqlite-vec required");
	db.loadExtension(extension);
	runMigrations(db);
	db.exec(
		"BEGIN IMMEDIATE;DELETE FROM embedding_index_state;DROP TABLE vec_embeddings;CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3] distance_metric=cosine);INSERT INTO classifications(id,name) VALUES('cls_secret','Secret')",
	);
	const compartment = compartmentFor(db, ["cls_secret"]);
	for (const id of ["a", "b"]) {
		db.prepare(
			"INSERT INTO memories(id,content,agent_id,type,compartment_id,created_at,updated_at) VALUES(?,?,'default','fact',?,'2026','2026')",
		).run(id, id, compartment);
		db.prepare(
			"INSERT INTO embeddings(id,content_hash,source_type,source_id,agent_id,compartment_id,vector,dimensions,chunk_text,created_at) VALUES(?,'equal','memory',?,'default',?,?,3,'classified','2026')",
		).run(id, id, compartment, new Float32Array([1, 0, 0]));
		syncEmbeddingCompartment(db, "embeddings", id);
	}
	for (let step = 0; step < 100; step++) {
		if (repairVectorAdmissionStepInTx(db, "vec_embeddings", "embeddings").phase === "ready") break;
		if (step === 99) throw new Error("repair did not finish");
	}
	db.exec("COMMIT");
	db.close();
	return { root, path, compartment };
}

async function command(root: string, args: readonly string[]) {
	const program = new Command();
	registerVectorCommands(program, {
		AGENTS_DIR: root,
		signetLogo: () => "Signet",
		daemonOwnsWorkspace: async () => false,
	});
	await program.parseAsync(["node", "signet", "migrate-vectors", ...args]);
}

test("migrate-vectors recognizes classified admission partitions with an empty base", async () => {
	const { root } = fixture();
	const lines: string[] = [];
	const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => lines.push(args.join(" ")));
	try {
		await command(root, ["--dry-run"]);
		expect(lines.join("\n")).toContain("admission partitions");
		expect(lines.join("\n")).not.toContain("Migration Plan:");
	} finally {
		log.mockRestore();
		rmSync(root, { recursive: true, force: true });
	}
});

for (const keepBlobs of [false, true])
	test(`offline vector repair preserves classified rows and equal hashes, keepBlobs=${keepBlobs}`, async () => {
		const { root, path, compartment } = fixture();
		try {
			const interrupted = new Database(path);
			interrupted.exec("UPDATE vector_shard_repairs SET phase='pending' WHERE projection='vec_embeddings'");
			interrupted.close();
			await command(root, ["--yes", ...(keepBlobs ? ["--keep-blobs"] : [])]);
			const db = new Database(path, { readonly: true });
			try {
				expect(
					db
						.query(
							"SELECT id,agent_id,compartment_id,content_hash,vector IS NOT NULL payload FROM embeddings ORDER BY id",
						)
						.all(),
				).toEqual(
					["a", "b"].map((id) => ({
						id,
						agent_id: "default",
						compartment_id: compartment,
						content_hash: "equal",
						payload: 1,
					})),
				);
				expect(db.query("SELECT phase FROM vector_shard_repairs WHERE projection='vec_embeddings'").get()).toEqual({
					phase: "ready",
				});
				expect(
					db
						.query(
							"SELECT COUNT(*) n FROM vector_shard_members m JOIN vector_shard_keys k ON k.id=m.partition_id WHERE k.retired_generation IS NULL AND k.compartment_id=? AND k.agent_id='default'",
						)
						.get(compartment),
				).toEqual({ n: 2 });
			} finally {
				db.close();
			}
			await command(root, ["--yes", ...(keepBlobs ? ["--keep-blobs"] : [])]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

test("offline vector repair cannot race the daemon's kernel workspace lock", async () => {
	const { root, path } = fixture();
	const lock = acquireSingleInstanceLock(join(root, ".daemon", "daemon.lock"));
	if (!lock) throw new Error("fixture lock unavailable");
	try {
		const db = new Database(path, { readonly: true });
		const before = db.query("SELECT * FROM embeddings ORDER BY id").all();
		await expect(command(root, ["--yes"])).rejects.toThrow("workspace lock");
		expect(db.query("SELECT * FROM embeddings ORDER BY id").all()).toEqual(before);
		db.close();
	} finally {
		releaseSingleInstanceLock(lock);
		rmSync(root, { recursive: true, force: true });
	}
});
