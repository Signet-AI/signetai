import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	addDiscordSource,
	addGitHubSource,
	addNotionSource,
	loadSourcesConfig,
	markSourceIndexed,
	type SignetSourceEntry,
} from "@signet/core";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { LOCAL_AUTHOR } from "../../auth/audit-owner";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor } from "../../db/owner/accessor";
import { putSecret, setSecretKeyringAdapterForTests } from "../../secrets/secrets";
import { type SourceIndexJob, SourceRuns } from "../../sources/lifecycle/source-runs";
import { admitDueSources } from "../../sources/lifecycle/source-schedule";
import { setDiscordGatewaySocketFactoryForTest } from "../../sources/providers/discord/provider";
import type { NativeMemoryBridgeHandle } from "../../sources/providers/native-memory/provider";
import { registerSourcesRoutes } from "./sources-routes";

const writeIdentity = { agentId: "default", authorUserId: "local", authorCredential: "local" };
const guild = "123456789012345678";

let dir = "";
let previousPath: string | undefined;
let runs = new SourceRuns();
let sockets: GatewaySocket[] = [];

class GatewaySocket {
	onopen: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onclose: ((event: CloseEvent) => void) | null = null;
	closed = false;
	send(): void {}
	close(code = 1000): void {
		if (this.closed) return;
		this.closed = true;
		queueMicrotask(() => this.onclose?.(new CloseEvent("close", { code })));
	}
}

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "signet-source-admission-"));
	previousPath = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = dir;
	mkdirSync(join(dir, "memory"), { recursive: true });
	mkdirSync(join(dir, "vault"));
	writeFileSync(join(dir, "vault", "Note.md"), "# Note\n");
	await closeDbAccessor();
	await initTestDbAccessor(join(dir, "memory", "memories.db"));
	let stored: string | undefined;
	const read = async () =>
		stored === undefined ? { state: "missing" as const } : { state: "found" as const, value: stored };
	setSecretKeyringAdapterForTests({
		platform: "test",
		service: "ai.signet.secrets",
		account: "source-run-admission",
		get: read,
		getStatus: read,
		async set(value: string) {
			stored = value;
			return { state: "found" as const, value };
		},
	});
	await putSecret("DISCORD_BOT_TOKEN", "bot-token");
	sockets = [];
	setDiscordGatewaySocketFactoryForTest(() => {
		const socket = new GatewaySocket();
		sockets.push(socket);
		return socket;
	});
	runs = new SourceRuns();
});

afterEach(async () => {
	await runs.stop();
	setDiscordGatewaySocketFactoryForTest(null);
	setSecretKeyringAdapterForTests(null);
	await closeDbAccessor();
	if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousPath;
	rmSync(dir, { recursive: true, force: true });
});

function app(startBridge?: () => NativeMemoryBridgeHandle): Hono {
	const hono = new Hono();
	hono.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		c.set("author", LOCAL_AUTHOR);
		await next();
	});
	registerSourcesRoutes(hono, { agentsDir: dir, runs, startBridge, recordIndexOperation: async () => {} });
	return hono;
}

function gatewaySource(): SignetSourceEntry {
	const added = addDiscordSource(
		{ guildIds: [guild], tokenRef: "DISCORD_BOT_TOKEN", syncMode: "gateway-tail", writeIdentity },
		dir,
	);
	if (!added.ok) throw new Error(added.error);
	return added.source;
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 500; attempt++) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("Timed out");
}

const admitDue = (now = Date.now()): void =>
	admitDueSources({ agentsDir: dir, runs, recordIndexOperation: async () => {} }, now);

test("a gateway tail that was already indexed reconnects when the daemon starts (#2551)", async () => {
	const source = gatewaySource();
	markSourceIndexed(source.id, undefined, dir);
	admitDue();
	await waitFor(() => sockets.length === 1);
	expect(runs.job("default", source.id)?.status).toBe("running");
	admitDue(Date.now() + 60_000);
	await Bun.sleep(20);
	expect(sockets).toHaveLength(1);
});

test("new settings replace a running gateway tail instead of returning it (#2551)", async () => {
	const source = gatewaySource();
	admitDue();
	await waitFor(() => sockets.length === 1);
	const before = runs.job("default", source.id);
	const response = await app().request(`/api/sources/${encodeURIComponent(source.id)}`, {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ channelFilter: ["general"] }),
	});
	expect(response.status).toBe(202);
	const body: { readonly job: SourceIndexJob } = await response.json();
	expect(body.job.id).not.toBe(before?.id);
	await waitFor(() => sockets.length === 2);
	expect(sockets.map((socket) => socket.closed)).toEqual([true, false]);
	expect(runs.job("default", source.id)?.id).toBe(body.job.id);
});

test("a fatal gateway close ends the job and is not retried on a schedule", async () => {
	const source = gatewaySource();
	admitDue();
	await waitFor(() => sockets.length === 1);
	sockets[0]?.close(4004);
	await waitFor(() => runs.job("default", source.id)?.status === "error");
	admitDue(Date.now() + 24 * 60 * 60 * 1_000);
	await Bun.sleep(20);
	expect(sockets).toHaveLength(1);
});

test("a restart indexes sources whose settings were saved while the daemon was down", async () => {
	const fetched = spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({}, { status: 401 }));
	try {
		const github = addGitHubSource({ repos: ["owner/repo"], writeIdentity }, dir);
		const current = addGitHubSource({ repos: ["owner/indexed"], writeIdentity }, dir);
		const notion = addNotionSource({ tokenRef: "DISCORD_BOT_TOKEN", writeIdentity }, dir);
		if (!github.ok || !current.ok || !notion.ok) throw new Error("source setup failed");
		markSourceIndexed(current.source.id, undefined, dir);
		admitDue();
		expect(runs.job("default", github.source.id)).toBeDefined();
		expect(runs.job("default", notion.source.id)).toBeDefined();
		expect(runs.job("default", current.source.id)).toBeUndefined();
		await runs.stop();
	} finally {
		fetched.mockRestore();
	}
});

test("duplicate requests share one job and schedule no retry timers (#1800)", async () => {
	let syncs = 0;
	let release = (): void => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const routes = app(() => ({
		syncExisting: async () => {
			syncs++;
			await gate;
			return 1;
		},
		getLastSyncResult: () => ({ status: "complete", scanned: 1, indexed: 1, rejected: 0, pausedSources: [] }),
		close: async () => {},
	}));
	const add = async (): Promise<string> => {
		const response = await routes.request("/api/sources/obsidian", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ path: join(dir, "vault"), name: "Vault" }),
		});
		const body: { readonly job: SourceIndexJob } = await response.json();
		return body.job.id;
	};
	const first = await add();
	await waitFor(() => syncs === 1);
	const timers = spyOn(globalThis, "setTimeout");
	try {
		const ids: string[] = [];
		for (let request = 0; request < 8; request++) ids.push(await add());
		await Bun.sleep(180);
		expect(new Set([first, ...ids]).size).toBe(1);
		expect(timers.mock.calls.filter(([, delay]) => delay === 0 || delay === 50)).toHaveLength(0);
		expect(syncs).toBe(1);
	} finally {
		timers.mockRestore();
		release();
	}
	await waitFor(() => loadSourcesConfig(dir).sources[0]?.lastIndexedAt !== undefined);
	expect(syncs).toBe(1);
});
