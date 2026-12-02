import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAgentsDir } from "./mcp-stdio-runtime";

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
});

test("binds the MCP server to a daemon's workspace while the daemon is still migrating", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "signet-mcp-workspace-"));
	const body = { status: "migrating", pid: process.pid, agentsDir: workspace, db: false };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: (request) => Response.json(body, { status: new URL(request.url).pathname === "/health" ? 503 : 200 }),
	});
	cleanup = async () => {
		await server.stop(true);
		rmSync(workspace, { recursive: true, force: true });
	};
	expect(await resolveAgentsDir(`http://127.0.0.1:${server.port}`)).toBe(workspace);
});

test("does not bind a workspace when the daemon is not alive", async () => {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({}, { status: 503 }) });
	cleanup = async () => {
		await server.stop(true);
	};
	expect(await resolveAgentsDir(`http://127.0.0.1:${server.port}`)).toBeUndefined();
});
