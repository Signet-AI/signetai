import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Hono } from "hono";
import { reservePort } from "../../../../../tests/support/reserve-port";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { resetCrossAgentStateForTest } from "../../agents/cross-agent/messages";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor } from "../../db/owner/accessor";
import { registerHooksRoutes } from "../routes/hooks-routes";
import { createMcpServer } from "./tools";

const previousPath = process.env.SIGNET_PATH;
const previousOrigins = process.env.SIGNET_ACP_ALLOWED_ORIGINS;
const slowerThanDefaultMs = 10_500;
let dir = "";
let remoteDelayMs = 0;
let remote: ReturnType<typeof Bun.serve> | undefined;
let daemon: ReturnType<typeof Bun.serve> | undefined;
let acpBaseUrl = "";
const client = new Client({ name: "acp-timeout-test", version: "1.0.0" });

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "signet-acp-timeout-"));
	process.env.SIGNET_PATH = dir;
	await initTestDbAccessor(join(dir, "memory.db"), { agentsDir: dir });
	const remotePort = await reservePort();
	acpBaseUrl = `http://127.0.0.1:${remotePort}`;
	process.env.SIGNET_ACP_ALLOWED_ORIGINS = acpBaseUrl;
	remote = Bun.serve({
		port: remotePort,
		hostname: "127.0.0.1",
		idleTimeout: 60,
		fetch: async () => {
			await Bun.sleep(remoteDelayMs);
			return Response.json({ run_id: "run-1" });
		},
	});
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		c.set("author", { userId: null, credential: "local" });
		await next();
	});
	registerHooksRoutes(app);
	const port = await reservePort();
	daemon = Bun.serve({ port, hostname: "127.0.0.1", idleTimeout: 60, fetch: app.fetch });
	const server = await createMcpServer({ daemonUrl: `http://127.0.0.1:${port}`, version: "test" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	await client.connect(clientSide);
});

afterAll(async () => {
	await client.close();
	await daemon?.stop(true);
	await remote?.stop(true);
	resetCrossAgentStateForTest();
	await closeDbAccessor();
	if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousPath;
	if (previousOrigins === undefined) Reflect.deleteProperty(process.env, "SIGNET_ACP_ALLOWED_ORIGINS");
	else process.env.SIGNET_ACP_ALLOWED_ORIGINS = previousOrigins;
	rmSync(dir, { recursive: true, force: true });
});

async function call(name: string, args: Readonly<Record<string, unknown>>): Promise<string> {
	const result = await client.callTool({ name, arguments: { ...args } });
	return JSON.stringify(result.content);
}

function send(timeoutMs: number): Promise<string> {
	return call("agent_message_send", {
		content: "hello",
		to_agent_id: "default",
		via: "acp",
		acp_base_url: acpBaseUrl,
		acp_target_agent_name: "remote",
		acp_timeout_ms: timeoutMs,
	});
}

test("agent_message_send and retry wait as long as the relay they asked for", async () => {
	remoteDelayMs = slowerThanDefaultMs;
	const sent = await send(30_000);
	expect(sent).not.toContain("Send failed");
	expect(sent).toContain("delivered");

	remoteDelayMs = 500;
	const indeterminate = await send(50);
	const messageId = /\\"id\\":\s*\\"([^"\\]+)/.exec(indeterminate)?.[1] ?? "";
	expect(indeterminate).toContain("indeterminate");
	expect(messageId).not.toBe("");

	remoteDelayMs = 0;
	const retried = await call("agent_message_retry", { message_id: messageId });
	expect(retried).not.toContain("Retry failed");
}, 60_000);
