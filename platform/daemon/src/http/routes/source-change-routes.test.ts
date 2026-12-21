import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	addDiscordSource,
	addImportedSource,
	loadSourcesConfig,
	removeSource,
	type SignetSourceEntry,
} from "@signet/core";
import { Hono } from "hono";
import { LOCAL_AUTHOR } from "../../auth/audit-owner";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor } from "../../db/owner/accessor";
import { clearSourceIndexProgressForTests } from "../../sources/lifecycle/index-progress";
import type { NativeMemoryBridgeHandle } from "../../sources/providers/native-memory/provider";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { registerSourceChangeRoutes } from "./source-change-routes";
import { registerSourcesRoutes } from "./sources-routes";

let dir = "";
let previousPath: string | undefined;
let fetchSpy: ReturnType<typeof spyOn> | undefined;

beforeEach(async () => {
	clearSourceIndexProgressForTests();
	dir = mkdtempSync(join(tmpdir(), "signet-source-change-"));
	for (const vault of ["vault-a", "vault-b"]) {
		mkdirSync(join(dir, vault), { recursive: true });
		writeFileSync(join(dir, vault, "Note.md"), "# Note\n");
	}
	previousPath = process.env.SIGNET_PATH;
	process.env.SIGNET_PATH = dir;
	mkdirSync(join(dir, "memory"), { recursive: true });
	await closeDbAccessor();
	await initTestDbAccessor(join(dir, "memory", "memories.db"));
	fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () =>
		Response.json({ message: "offline" }, { status: 401 }),
	);
});

afterEach(async () => {
	fetchSpy?.mockRestore();
	clearSourceIndexProgressForTests();
	await closeDbAccessor();
	if (previousPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousPath;
	rmSync(dir, { recursive: true, force: true });
});

function app(): Hono {
	const hono = new Hono();
	hono.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		c.set("author", LOCAL_AUTHOR);
		await next();
	});
	registerSourcesRoutes(hono, {
		agentsDir: dir,
		startBridge: () =>
			({
				syncExisting: async () => 0,
				getLastSyncResult: () => ({ status: "complete", scanned: 0, indexed: 0, rejected: 0, pausedSources: [] }),
				close: async () => {},
			}) satisfies NativeMemoryBridgeHandle,
		purgeNativeSource: async () => 0,
		recordIndexOperation: async () => {},
	});
	return hono;
}

async function send(method: string, path: string, body?: object): Promise<Response> {
	return app().request(path, {
		method,
		headers: { "content-type": "application/json" },
		...(body ? { body: JSON.stringify(body) } : {}),
	});
}

function stored(id: string): SignetSourceEntry | undefined {
	return loadSourcesConfig(dir).sources.find((source) => source.id === id);
}

async function created(kind: string, body: object): Promise<string> {
	const response = await send("POST", `/api/sources/${kind}`, body);
	expect(response.status).toBe(202);
	const json: { readonly source: { readonly id: string } } = await response.json();
	return json.source.id;
}

const discordSettings = {
	guildIds: ["123456789012345678"],
	tokenRef: "DISCORD_BOT_TOKEN",
	channelFilter: ["general"],
	since: "2026-01-01T00:00:00.000Z",
	maxMessagesPerChannel: 25,
	syncMode: "gateway-tail",
};

test("re-index keeps every stored Discord setting (#2337)", async () => {
	const id = await created("discord", { ...discordSettings, name: "Team" });
	const before = stored(id)?.providerSettings;
	const response = await send("POST", `/api/sources/${id}/reindex`);
	expect(response.status).toBe(202);
	expect(stored(id)?.providerSettings).toEqual(before);
	expect(stored(id)?.name).toBe("Team");
});

test("adding an existing Discord source merges instead of resetting settings (#2337)", async () => {
	const id = await created("discord", discordSettings);
	await created("discord", { guildIds: discordSettings.guildIds, name: "Renamed" });
	expect(stored(id)?.providerSettings).toMatchObject({
		tokenRef: "DISCORD_BOT_TOKEN",
		channelFilter: ["general"],
		since: "2026-01-01T00:00:00.000Z",
		maxMessagesPerChannel: 25,
		syncMode: "gateway-tail",
	});
	expect(stored(id)?.name).toBe("Renamed");
});

test("re-index works for a Discord Desktop cache source without guild ids (#2337)", async () => {
	const cache = join(dir, "discord");
	mkdirSync(cache, { recursive: true });
	const id = await created("discord", { syncMode: "desktop-cache", desktopCachePath: cache });
	expect((await send("POST", `/api/sources/${id}/reindex`)).status).toBe(202);
	expect(stored(id)?.providerSettings).toMatchObject({ syncMode: "desktop-cache", desktopCachePath: cache });
});

test.each([
	["POST", "/api/sources/github", { repos: ["owner/repo"], resourceTypes: ["issues", "discussions"] }],
	["PATCH", "", { resourceTypes: ["issues", "discussions"] }],
] as const)(
	"a %s GitHub update keeps the stored tokenRef for discussions (#2521)",
	async (method: string, path: string, body: object) => {
		const id = await created("github", { repos: ["owner/repo"], tokenRef: "GITHUB_TOKEN" });
		const response = await send(method, path || `/api/sources/${id}`, body);
		expect(response.status).toBe(202);
		expect(stored(id)?.providerSettings).toMatchObject({
			tokenRef: "GITHUB_TOKEN",
			resourceTypes: ["issues", "discussions"],
		});
	},
);

test("imported sources report no re-index capability and refuse re-index (#2321)", async () => {
	const imported = addImportedSource(
		{ fileName: "notes.csv", contentHash: "a".repeat(64), format: "csv", agentId: "default" },
		dir,
	);
	if (!imported.ok) throw new Error(imported.error);
	const vault = await created("obsidian", { root: join(dir, "vault-a") });
	const listed: { readonly sources: readonly { readonly id: string; readonly capabilities: object }[] } = await (
		await send("GET", "/api/sources")
	).json();
	expect(listed.sources.find((source) => source.id === imported.source.id)?.capabilities).toEqual({
		reindex: false,
		move: false,
	});
	expect(listed.sources.find((source) => source.id === vault)?.capabilities).toEqual({ reindex: true, move: true });
	expect((await send("POST", `/api/sources/${imported.source.id}/reindex`)).status).toBe(409);
});

test("moving an Obsidian source re-roots it instead of adding a second source (#2338)", async () => {
	const id = await created("obsidian", { root: join(dir, "vault-a"), name: "Notes" });
	const response = await send("PATCH", `/api/sources/${id}`, { root: join(dir, "vault-b") });
	expect(response.status).toBe(202);
	const body: {
		readonly source: { readonly id: string };
		readonly previous: { readonly source: { readonly id: string } };
	} = await response.json();
	expect(body.previous.source.id).toBe(id);
	const vaults = loadSourcesConfig(dir).sources.filter((source) => source.kind === "obsidian");
	expect(vaults.map((source) => [source.root, source.name])).toEqual([[join(dir, "vault-b"), "Notes"]]);
	expect(vaults[0]?.id).toBe(body.source.id);
});

test.each([
	["missing", 400],
	["vault-b", 409],
	["link-b", 409],
] as const)("a folder move to %s is refused before the source is removed", async (folder: string, status: number) => {
	const id = await created("obsidian", { root: join(dir, "vault-a"), name: "Notes" });
	if (status === 409) await created("obsidian", { root: join(dir, "vault-b") });
	if (folder === "link-b") symlinkSync(join(dir, "vault-b"), join(dir, "link-b"));
	const before = stored(id);
	const response = await send("PATCH", `/api/sources/${id}`, { root: join(dir, folder) });
	expect(response.status).toBe(status);
	expect(stored(id)).toMatchObject({ generation: before?.generation, root: before?.root, name: "Notes" });
	const listed: { readonly sources: readonly { readonly id: string }[] } = await (
		await send("GET", "/api/sources")
	).json();
	expect(listed.sources.some((source) => source.id === id)).toBe(true);
});

test("a PATCH whose body arrives after the source was deleted does not recreate it", async () => {
	const id = await created("discord", discordSettings);
	const routes = app();
	let resume!: (body: string) => void;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			resume = (text) => {
				controller.enqueue(new TextEncoder().encode(text));
				controller.close();
			};
		},
	});
	const patched = routes.request(
		new Request(`http://local/api/sources/${encodeURIComponent(id)}`, {
			method: "PATCH",
			headers: { "content-type": "application/json" },
			body,
			duplex: "half",
		} as RequestInit),
	);
	await Bun.sleep(20);
	const removed = await routes.request(`/api/sources/${encodeURIComponent(id)}`, { method: "DELETE" });
	expect(removed.status).toBe(200);
	expect(await removed.json()).toMatchObject({ removal: "removed" });
	resume(JSON.stringify({ name: "resurrected" }));
	expect((await patched).status).toBe(404);
	expect(stored(id)).toBeUndefined();
});

describe("a change waiting for the source lease", () => {
	function gatedRoutes() {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const hono = new Hono();
		registerSourceChangeRoutes(hono, {
			agentsDir: dir,
			writer: () => ({ ok: true, identity: { agentId: "default", authorUserId: "local", authorCredential: "local" } }),
			find: (sourceId) => loadSourcesConfig(dir).sources.find((source) => source.id === sourceId),
			denied: () => false,
			remove: async () => new Response(null, { status: 500 }),
			lease: async () => {
				await gate;
				return () => {};
			},
			refusal: async () => undefined,
			index: (source) => ({ id: "job", sourceId: source.id, status: "queued", queuedAt: new Date().toISOString() }),
			present: (_c, source) => source,
		});
		return { hono, open };
	}

	function discord(): SignetSourceEntry {
		const added = addDiscordSource({ ...discordSettings, syncMode: "gateway-tail" }, dir);
		if (!added.ok) throw new Error(added.error);
		return added.source;
	}

	test.each([
		["POST", "reindex", undefined],
		["PATCH", "", { name: "resurrected" }],
	] as const)("%s %s returns 404 when the source was removed meanwhile", async (method, suffix, body) => {
		const source = discord();
		const { hono, open } = gatedRoutes();
		const pending = hono.request(`/api/sources/${encodeURIComponent(source.id)}${suffix ? `/${suffix}` : ""}`, {
			method,
			headers: { "content-type": "application/json" },
			...(body ? { body: JSON.stringify(body) } : {}),
		});
		await Bun.sleep(10);
		expect(removeSource(source.id, dir).ok).toBe(true);
		open();
		expect((await pending).status).toBe(404);
		expect(stored(source.id)).toBeUndefined();
	});

	test("re-index returns 409 when the source was re-added with a new generation meanwhile", async () => {
		const source = discord();
		const { hono, open } = gatedRoutes();
		const pending = hono.request(`/api/sources/${encodeURIComponent(source.id)}/reindex`, { method: "POST" });
		await Bun.sleep(10);
		expect(removeSource(source.id, dir).ok).toBe(true);
		const readded = discord();
		open();
		expect((await pending).status).toBe(409);
		expect(stored(source.id)?.generation).toBe(readded.generation);
	});
});

test.each([
	[{ unknown: true }, 400],
	[{ repos: ["other/repo"] }, 409],
	[{ maxItemsPerRepo: "many" }, 400],
] as const)("PATCH %j answers %i without changing the source", async (body: object, status: number) => {
	const id = await created("github", { repos: ["owner/repo"] });
	const before = stored(id);
	expect((await send("PATCH", `/api/sources/${id}`, body)).status).toBe(status);
	expect(stored(id)).toEqual(before);
});
