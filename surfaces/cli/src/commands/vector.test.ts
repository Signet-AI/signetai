import { open, openConnection as Database, maintenanceCall, type CoreHandle } from "@signet/core-binding";
import { expect, test, spyOn } from "bun:test";
import { compartmentFor, syncEmbeddingCompartment } from "@signet/core";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { registerVectorCommands } from "./vector";
const now = "2026-12-12T12:00:00.000Z";
const scope = {
	kind: "workspaceBackup",
	principal: { kind: "workspaceMaintenance", operatorId: "vector-test", local: true },
} as const;
const options = { now, networkFilesystem: false };
function repair(handle: CoreHandle) {
	return maintenanceCall(handle, "index.admissionRepairStep", {
		requestId: crypto.randomUUID(),
		now,
		scope,
		projection: "vec_embeddings",
		store: "embeddings",
		budget: { maxRows: 100, maxBytes: 1048576, maxWorkUnits: 100000, deadlineMs: 30000 },
	});
}

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "vector-migration-org-"));
	mkdirSync(join(root, "memory"));
	const path = join(root, "memory", "memories.db");
	const handle = open(path, options);
	const db = handle.connection();
	db.exec("PRAGMA journal_mode=WAL");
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
	db.exec("COMMIT");
	for (let step = 0; step < 100; step++) {
		if (repair(handle).phase === "ready") break;
		if (step === 99) throw new Error("repair did not finish");
	}
	handle.close();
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
			const interrupted = Database(path, options);
			interrupted.exec("UPDATE vector_shard_repairs SET phase='pending' WHERE projection='vec_embeddings'");
			interrupted.close();
			await command(root, ["--yes", ...(keepBlobs ? ["--keep-blobs"] : [])]);
			const db = Database(path, { ...options, readonly: true });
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
	const lock = open(path, options);
	try {
		const db = Database(path, { ...options, readonly: true });
		const before = db.query("SELECT * FROM embeddings ORDER BY id").all();
		await expect(command(root, ["--yes"])).rejects.toThrow("workspace lock");
		expect(db.query("SELECT * FROM embeddings ORDER BY id").all()).toEqual(before);
		db.close();
	} finally {
		lock.close();
		rmSync(root, { recursive: true, force: true });
	}
});
for (const partial of [false, true])
	test(`zvec cleanup requires complete verified repair, partial=${partial}`, async () => {
		const { root, path } = fixture();
		const zvec = join(root, "memory", "vectors.zvec");
		writeFileSync(zvec, "legacy vector artifact");
		try {
			const db = Database(path, options);
			db.exec("UPDATE vector_shard_repairs SET phase='pending' WHERE projection='vec_embeddings'");
			if (partial)
				db.prepare(
					"INSERT INTO embeddings(id,content_hash,source_type,source_id,agent_id,vector,dimensions,chunk_text,created_at) VALUES('orphan','equal','memory','missing','default',?,3,'','2026')",
				).run(new Float32Array([1, 0, 0]));
			db.close();
			if (partial) {
				await expect(command(root, ["--yes", "--remove-zvec"])).rejects.toThrow("partial");
				expect(existsSync(zvec)).toBe(true);
			} else {
				await command(root, ["--yes", "--remove-zvec"]);
				expect(existsSync(zvec)).toBe(false);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

test("failed vector repair retains zvec and BLOBs and releases its native lock", async () => {
	const { root, path } = fixture();
	const zvec = join(root, "memory", "vectors.zvec");
	writeFileSync(zvec, "legacy vector artifact");
	try {
		const db = Database(path, options);
		db.exec(
			"UPDATE vector_shard_repairs SET phase='pending' WHERE projection='vec_embeddings'; UPDATE embeddings SET dimensions=0; DROP TABLE vec_embeddings",
		);
		db.close();
		await expect(command(root, ["--yes", "--remove-zvec"])).rejects.toThrow("dimensions");
		expect(existsSync(zvec)).toBe(true);
		const reopened = open(path, options);
		try {
			expect(reopened.connection().prepare("SELECT count(*) n FROM embeddings WHERE vector IS NOT NULL").get()?.n).toBe(
				2,
			);
		} finally {
			reopened.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
