import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { open, maintenanceCall } from "@signet/core-binding";
import { openOfflineCoreHost, offlineCoreOptions } from "./offline-core";

test("successful pages and chunks renew idle expiry beyond five minutes total age", async () => {
	const root = mkdtempSync(join(tmpdir(), "portable-renewal-"));
	const workspace = join(root, "import");
	mkdirSync(join(workspace, "memory"), { recursive: true });
	const now = new Date().toISOString();
	open(join(workspace, "memory", "memories.db"), { now, networkFilesystem: false }).close();
	const host = await openOfflineCoreHost(offlineCoreOptions(workspace, "write", "refuse"));
	await host.initialize(now);
	const exported = open(join(root, "export.db"), { now, networkFilesystem: false });
	const principal = { kind: "workspaceMaintenance", operatorId: "signet-cli", local: true } as const;
	const scope = { kind: "workspaceBackup", principal } as const;
	const snapshot = maintenanceCall(exported, "offline.exportOpen", {
		now,
		scope,
		budget: { maxRows: 100000, maxBytes: 1073741824, maxWorkUnits: 100000, deadlineMs: 30000 },
	});
	const imported = await host.call("offline.importOpen", { now, principal });
	const chunk = (id: string) =>
		host.call("offline.importChunk", {
			now,
			principal,
			importId: imported.importId,
			requestId: id,
			bundle: { memories: [], entities: [], relations: [] },
		});
	const page = () =>
		maintenanceCall(exported, "offline.exportPage", {
			scope,
			snapshotId: snapshot.snapshotId,
			maxRows: 1,
			maxBytes: 1048576,
			includeEmbeddings: false,
		});
	try {
		await Bun.sleep(200000);
		await chunk("renew-200");
		expect(page().complete).toBe(true);
		await Bun.sleep(110000);
		await chunk("renew-310");
		expect(page().complete).toBe(true);
		await Bun.sleep(301000);
		await expect(chunk("idle-expired")).rejects.toThrow();
		expect(() => page()).toThrow("expired");
	} finally {
		await host.close();
		exported.close();
		rmSync(root, { recursive: true, force: true });
	}
}, 650000);
