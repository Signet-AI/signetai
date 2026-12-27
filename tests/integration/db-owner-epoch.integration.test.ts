import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { migrate, open, type CoreHandle } from "../../platform/core/binding/index.js";
import { z } from "zod";

const healthSchema = z.object({
	pid: z.number(),
	agentsDir: z.string(),
	status: z.string(),
	dbOwner: z
		.object({
			pid: z.number().nullable(),
			state: z.string(),
			lastError: z.string().nullable(),
			staleEpoch: z.boolean().optional(),
		})
		.nullable(),
});
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
		throw error;
	}
}
async function unusedPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No fixture port");
	await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	return address.port;
}

test("real daemon permanently retires stale writes while reads remain available", async () => {
	const root = mkdtempSync(join(tmpdir(), "signet-epoch-"));
	const workspace = join(root, "workspace");
	const home = join(root, "home");
	mkdirSync(join(workspace, "data"), { recursive: true });
	mkdirSync(home);
	const path = join(workspace, "data", "signet.db");
	migrate(path, { networkFilesystem: false, now: new Date().toISOString(), targetVersion: 196 });
	writeFileSync(join(workspace, "workspace-layout.json"), JSON.stringify({ version: 2 }));
	writeFileSync(
		join(workspace, "agent.yaml"),
		"version: 1\nconfigVersion: 9\nembedding:\n  provider: none\nharnesses: []\nauth:\n  mode: local\nmemory:\n  dreaming:\n    enabled: false\n  pipelineV2:\n    enabled: false\n    reranker:\n      enabled: false\n",
	);
	const port = await unusedPort();
	const endpoint = `http://127.0.0.1:${port}`;
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: home,
		SIGNET_PATH: workspace,
		SIGNET_PORT: String(port),
		SIGNET_HOST: "127.0.0.1",
		SIGNET_BIND: "127.0.0.1",
		SIGNET_TELEMETRY_OPTOUT: "1",
		SIGNET_DAEMON_URL: endpoint,
	};
	delete env.HERMES_HOME;
	delete env.CODEX_HOME;
	delete env.SIGNET_WORKSPACE;
	const child = spawn(process.execPath, ["src/daemon.ts"], {
		cwd: resolve(import.meta.dir, "../../platform/daemon"),
		env,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
	const childPid = child.pid;
	if (childPid === undefined) throw new Error("Daemon fixture did not start");
	const pid: number = childPid;
	let output = "";
	child.stdout.on("data", (chunk: Buffer) => {
		output = (output + chunk.toString()).slice(-262144);
	});
	child.stderr.on("data", (chunk: Buffer) => {
		output = (output + chunk.toString()).slice(-262144);
	});
	const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
	function kill(signal: NodeJS.Signals): void {
		try {
			process.kill(-pid, signal);
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ESRCH") throw error;
		}
	}
	const onExit = () => kill("SIGKILL");
	process.once("exit", onExit);
	let next: CoreHandle | undefined;
	let ownerPid: number | null = null;
	try {
		let ready = false;
		let lastHealth: unknown;
		const deadline = Date.now() + 30000;
		while (Date.now() < deadline && alive(pid)) {
			try {
				const response = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(1000) });
				lastHealth = await response.json();
				const health = healthSchema.parse(lastHealth);
				expect(health.pid).toBe(pid);
				expect(health.agentsDir).toBe(workspace);
				ownerPid = health.dbOwner?.pid ?? null;
				if (health.status === "healthy") {
					ready = true;
					break;
				}
			} catch (error) {
				if (!(error instanceof TypeError) && !(error instanceof DOMException)) throw error;
			}
			await Bun.sleep(50);
		}
		expect(ready, `${JSON.stringify(lastHealth)}\n${output}`).toBe(true);
		expect(ownerPid).not.toBeNull();
		const before = await fetch(`${endpoint}/api/memory/remember`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ agentId: "default", content: "epoch handoff keeps durable evidence" }),
		});
		const remembered: unknown = await before.json();
		expect(before.ok, `${JSON.stringify(remembered)}\n${output}`).toBe(true);
		const { id } = z.object({ id: z.string() }).parse(remembered);
		next = open(path, { networkFilesystem: false, now: new Date().toISOString(), lock: "external" });
		const failed = await fetch(`${endpoint}/api/memory/remember`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ agentId: "default", content: "a stale owner must never commit this" }),
		});
		const failure = await failed.text();
		expect(failed.ok, failure).toBe(false);
		expect(failure, output).toMatch(/stale|epoch/i);
		const read = await fetch(`${endpoint}/api/memory/${id}?agentId=default`);
		expect(read.ok, await read.clone().text()).toBe(true);
		expect(await read.text()).toContain("epoch handoff keeps durable evidence");
		const health = healthSchema.parse(await (await fetch(`${endpoint}/health`)).json());
		expect(health.dbOwner?.pid).toBe(ownerPid);
		expect(health.dbOwner?.staleEpoch).toBe(true);
		expect(health.status).toBe("degraded");
		expect(health.dbOwner?.state).toBe("retired");
		expect(health.dbOwner?.lastError).toBe("another owner took over this workspace");
		const recall = await fetch(`${endpoint}/api/memory/recall`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ agentId: "default", query: "epoch handoff", limit: 5 }),
		});
		expect(recall.status, `${await recall.clone().text()}\n${output}`).toBe(200);
		expect(await recall.json()).toMatchObject({ results: [expect.objectContaining({ id })] });
		const integrity = z.object({
			databaseIntegrity: z.object({ state: z.string(), repairGuidance: z.string().nullable() }),
		});
		const status = integrity.parse(await (await fetch(`${endpoint}/health`)).json());
		expect(status.databaseIntegrity.state).not.toBe("unavailable");
		expect(status.databaseIntegrity.repairGuidance).toBeNull();
		if (ownerPid === null) throw new Error("Missing retired owner PID");
		process.kill(ownerPid, "SIGKILL");
		await Bun.sleep(500);
		for (const [route, body] of [
			["/api/memory/recall", { agentId: "default", query: "epoch handoff" }],
			["/api/hooks/session-start", { agentId: "default", sessionKey: "retired-session", harness: "claude-code" }],
			["/api/hooks/session-end", { agentId: "default", sessionKey: "retired-session", harness: "claude-code" }],
		] as const) {
			const response = await fetch(`${endpoint}${route}`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(response.status, await response.clone().text()).toBe(503);
			expect(await response.text()).toContain("another owner took over this workspace");
		}
		const after = healthSchema.parse(await (await fetch(`${endpoint}/health`)).json());
		expect(after.dbOwner?.state).toBe("retired");
		expect(after.dbOwner?.pid).toBeNull();
		const rows = next.connection().query("SELECT content, access_count FROM memories ORDER BY rowid").all();
		expect(rows).toEqual([{ content: "epoch handoff keeps durable evidence", access_count: 0 }]);
		kill("SIGTERM");
		expect(await exited, output).toBe(0);
		const cleanupDeadline = Date.now() + 5000;
		while (ownerPid !== null && alive(ownerPid) && Date.now() < cleanupDeadline) await Bun.sleep(20);
		expect(alive(pid)).toBe(false);
		if (ownerPid !== null) expect(alive(ownerPid)).toBe(false);
	} finally {
		try {
			next?.close();
		} finally {
			kill("SIGKILL");
			await exited;
			process.removeListener("exit", onExit);
			rmSync(root, { recursive: true, force: true });
		}
	}
}, 45000);
