import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { coreCall, openConnection } from "../../../platform/core/binding/index";
import { resolveWorkspaceLayout } from "../../../platform/core/src/workspace-layout";
import { OrgDaemon } from "./daemon";

test("a booting daemon rebuilds a stale vector projection right after the database owner is ready", async () => {
	const daemon = await OrgDaemon.create();
	try {
		await daemon.stop();
		const path = resolveWorkspaceLayout(daemon.workspace).database;
		const ready = () => {
			const db = openConnection(path, {
				networkFilesystem: false,
				now: new Date().toISOString(),
				readonly: true,
				lock: "external",
			});
			try {
				return coreCall<boolean>(db, "shards.vector_ready", { projection: "vec_embeddings", store: "embeddings" });
			} finally {
				db.close();
			}
		};
		const writer = new Database(path);
		try {
			writer.run("UPDATE vector_shard_repairs SET source_root = -1 WHERE projection = 'vec_embeddings'");
		} finally {
			writer.close();
		}
		expect(ready()).toBe(false);
		const started = performance.now();
		await daemon.start();
		while (!ready() && performance.now() - started < 60_000) await Bun.sleep(100);
		const elapsed = performance.now() - started;
		console.log("R16_PROJECTION_READY_AFTER_BOOT_MS", Math.round(elapsed));
		expect(ready()).toBe(true);
		expect(elapsed).toBeLessThan(20_000);
	} finally {
		await daemon.dispose();
	}
}, 300_000);
