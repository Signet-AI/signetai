import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOfflineCoreHost } from "./offline-core.js";
import { portablePrincipal } from "./portable-files.js";

test("an idle offline import expires, rolls back and releases its host locks", async () => {
	const root = mkdtempSync(join(tmpdir(), "import-expiry-"));
	const now = new Date().toISOString();
	mkdirSync(join(root, "memory"), { recursive: true });
	const host = await openOfflineCoreHost({
		workspace: root,
		now,
		principal: portablePrincipal,
		access: "write",
		online: "refuse",
		networkFilesystem: false,
	});
	try {
		await host.initialize(now);
		const opened = await host.call("offline.importOpen", { now, principal: portablePrincipal });
		await host.call("offline.importChunk", {
			now,
			principal: portablePrincipal,
			importId: opened.importId,
			requestId: "expiring-chunk",
			bundle: {
				memories: [{ id: "expired", content: "never committed", agent_id: "alice", visibility: "private" }],
				entities: [],
				relations: [],
			},
		});
		await Bun.sleep(300750);
		await expect(
			host.call("offline.importCommit", {
				now,
				principal: portablePrincipal,
				importId: opened.importId,
				requestId: "expired-commit",
			}),
		).rejects.toThrow("closed");
		const next = await openOfflineCoreHost({
			workspace: root,
			now,
			principal: portablePrincipal,
			access: "currentWrite",
			online: "refuse",
			networkFilesystem: false,
		});
		try {
			const inspected = await next.call("offline.inspect", {
				scope: { kind: "workspaceBackup", principal: portablePrincipal },
				includeMemoryCount: true,
			});
			expect(inspected.memoryCount).toBe(0);
		} finally {
			await next.close();
		}
	} finally {
		await host.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 330000);
