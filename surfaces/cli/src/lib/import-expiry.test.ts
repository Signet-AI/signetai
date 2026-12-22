import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOfflineCoreHost } from "./offline-core.js";
import { portablePrincipal } from "./portable-files.js";

test("offline host timer clamps renewed import lifetime to the six-hour ceiling", async () => {
	const root = mkdtempSync(join(tmpdir(), "import-hard-expiry-"));
	mkdirSync(join(root, "memory"));
	const options = {
		workspace: root,
		now: new Date().toISOString(),
		principal: portablePrincipal,
		access: "write",
		online: "refuse",
		networkFilesystem: false,
	} as const;
	const host = await openOfflineCoreHost(options);
	const clock = spyOn(performance, "now").mockReturnValue(0);
	try {
		await host.initialize(options.now);
		const { importId } = await host.call("offline.importOpen", { now: options.now, principal: portablePrincipal });
		clock.mockReturnValue(21599990);
		await host.call("offline.importChunk", {
			now: options.now,
			principal: portablePrincipal,
			importId,
			requestId: "near-ceiling",
			bundle: {
				memories: [{ id: "uncommitted", content: "evidence", agent_id: "a", visibility: "private" }],
				entities: [],
				relations: [],
			},
		});
		await Bun.sleep(100);
		await expect(
			host.call("offline.importCommit", {
				now: options.now,
				principal: portablePrincipal,
				importId,
				requestId: "too-late",
			}),
		).rejects.toThrow("closed");
		const next = await openOfflineCoreHost(options);
		try {
			expect(
				(
					await next.call("offline.inspect", {
						scope: { kind: "workspaceBackup", principal: portablePrincipal },
						includeMemoryCount: true,
					})
				).memoryCount,
			).toBe(0);
		} finally {
			await next.close();
		}
	} finally {
		clock.mockRestore();
		await host.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("an offline import waits five idle minutes by default", async () => {
	const root = mkdtempSync(join(tmpdir(), "import-default-expiry-"));
	mkdirSync(join(root, "memory"));
	const now = new Date().toISOString();
	const host = await openOfflineCoreHost({
		workspace: root,
		now,
		principal: portablePrincipal,
		access: "write",
		online: "refuse",
		networkFilesystem: false,
	});
	const timers = spyOn(globalThis, "setTimeout");
	try {
		await host.initialize(now);
		timers.mockClear();
		await host.call("offline.importOpen", { now, principal: portablePrincipal });
		expect(timers.mock.calls.map((call) => call[1])).toEqual([300000]);
	} finally {
		timers.mockRestore();
		await host.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("an idle offline import expires, rolls back and releases its host locks", async () => {
	const resourceIdleMs = 2000;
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
		resourceIdleMs,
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
		await Bun.sleep(resourceIdleMs + 750);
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
}, 30000);
