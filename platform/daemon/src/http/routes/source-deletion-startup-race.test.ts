import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addObsidianSource, loadSourcesConfig, type SignetSourceEntry } from "@signet/core";
import { Hono } from "hono";
import { parseAuthConfig } from "../../auth/config";
import { createIdentityMiddleware } from "../../auth/identity-middleware";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { logger } from "../../runtime/logging/logger";
import { beginSourceMutation } from "../../sources/lifecycle/deletion-lock";
import type { SourceIndexDeps } from "../../sources/lifecycle/source-index";
import { cleanupSourceDeletionTombstones, removeConfiguredSource } from "../../sources/lifecycle/source-removal";
import { SourceRuns } from "../../sources/lifecycle/source-runs";
import { admitDueSources } from "../../sources/lifecycle/source-schedule";
import {
	type NativeMemoryBridgeHandle,
	purgeNativeMemorySourceArtifacts,
	startNativeMemoryBridge,
} from "../../sources/providers/native-memory/provider";
import { registerSourcesRoutes } from "./sources-routes";

const HOUR_MS = 60 * 60 * 1_000;

function manualClock() {
	const delays: number[] = [];
	const waiting: Array<() => void> = [];
	return {
		delays,
		waiting: (): number => waiting.length,
		delay: (ms: number, signal: AbortSignal): Promise<void> =>
			new Promise((resolve, reject) => {
				delays.push(ms);
				const fire = (): void => resolve();
				waiting.push(fire);
				signal.addEventListener("abort", () => {
					waiting.splice(waiting.indexOf(fire), 1);
					reject(signal.reason);
				});
			}),
		tick: (): void => {
			for (const fire of waiting.splice(0)) fire();
		},
	};
}

describe("removing a source while it is being indexed", () => {
	let agentsDir = "";
	let vault = "";
	let previousSignetPath: string | undefined;
	let previousSignetAgentId: string | undefined;
	let clock = manualClock();
	let runs = new SourceRuns(clock.delay);

	beforeEach(async () => {
		clock = manualClock();
		runs = new SourceRuns(clock.delay);
		agentsDir = mkdtempSync(join(tmpdir(), "signet-startup-source-delete-"));
		vault = join(agentsDir, "vault");
		mkdirSync(join(vault, "permanent"), { recursive: true });
		for (const name of ["First", "Second", "Third"])
			writeFileSync(join(vault, "permanent", `${name}.md`), `# ${name}\n\n${name} source artifact.`);
		previousSignetPath = process.env.SIGNET_PATH;
		previousSignetAgentId = process.env.SIGNET_AGENT_ID;
		process.env.SIGNET_PATH = agentsDir;
		Reflect.deleteProperty(process.env, "SIGNET_AGENT_ID");
		mkdirSync(join(agentsDir, "memory"), { recursive: true });
		await closeDbAccessor();
		await initTestDbAccessor(join(agentsDir, "memory", "memories.db"));
	});

	afterEach(async () => {
		await runs.stop();
		await closeDbAccessor();
		if (previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
		else process.env.SIGNET_PATH = previousSignetPath;
		if (previousSignetAgentId === undefined) Reflect.deleteProperty(process.env, "SIGNET_AGENT_ID");
		else process.env.SIGNET_AGENT_ID = previousSignetAgentId;
		rmSync(agentsDir, { recursive: true, force: true });
	});

	function addVault(): SignetSourceEntry {
		const added = addObsidianSource({ root: vault, name: "Vault" }, agentsDir);
		if (added.ok === false) throw new Error(added.error);
		return added.source;
	}

	function indexDeps(startBridge: typeof startNativeMemoryBridge = startNativeMemoryBridge): SourceIndexDeps {
		return {
			agentsDir,
			runs,
			recordIndexOperation: async () => {},
			startBridge: (sources, options) =>
				startBridge(sources, { ...options, embeddingConfig: undefined, sourceFileDelayMs: 150 }),
		};
	}

	function app(deps: SourceIndexDeps, purgeNativeSource = purgeNativeMemorySourceArtifacts, runDrainMs = 5_000): Hono {
		const hono = new Hono();
		hono.use("*", createIdentityMiddleware(parseAuthConfig({ mode: "local" }, agentsDir), null));
		registerSourcesRoutes(hono, { ...deps, purgeNativeSource, runDrainMs });
		return hono;
	}

	function rows(sourceId: string): { readonly artifacts: number; readonly entities: number; readonly chunks: number } {
		return getDbAccessor().withReadDb((db) => {
			const count = (sql: string, ...params: readonly string[]): number =>
				Number(Reflect.get(Object(db.prepare(sql).get(...params)), "n"));
			return {
				artifacts: count("SELECT COUNT(*) AS n FROM memory_artifacts WHERE source_id = ?", sourceId),
				entities: count("SELECT COUNT(*) AS n FROM entities WHERE source_id = ?", sourceId),
				chunks: count("SELECT COUNT(*) AS n FROM embeddings WHERE source_id LIKE ?", `${sourceId}:%`),
			};
		});
	}

	function tombstones(): readonly unknown[] {
		const path = join(agentsDir, ".daemon", "source-deletion-tombstones.json");
		return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
	}

	async function waitFor(predicate: () => boolean): Promise<void> {
		for (let attempt = 0; attempt < 500; attempt++) {
			if (predicate()) return;
			await Bun.sleep(10);
		}
		throw new Error("Timed out waiting for source indexing");
	}

	const settledRun = (sourceId: string): boolean => runs.job("default", sourceId)?.status === "complete";

	it.each(["startup", "poll", "joined request"] as const)(
		"a %s run leaves no rows once the source is reported removed (#2298)",
		async (kind) => {
			const source = addVault();
			const deps = indexDeps();
			const routes = app(deps);
			admitDueSources(deps, Date.now());
			if (kind === "poll") {
				await waitFor(() => settledRun(source.id));
				for (const name of ["First", "Second", "Third"])
					writeFileSync(join(vault, "permanent", `${name}.md`), `# ${name}\n\nEdited before the next poll.`);
				admitDueSources(deps, Date.now() + HOUR_MS);
				await waitFor(() =>
					getDbAccessor().withReadDb(
						(db) => db.prepare("SELECT 1 FROM memory_artifacts WHERE content LIKE '%Edited before%'").get() != null,
					),
				);
			} else await waitFor(() => rows(source.id).artifacts > 0);
			if (kind === "joined request") {
				const running = runs.job("default", source.id);
				const reindex = await routes.request(`/api/sources/${encodeURIComponent(source.id)}/reindex`, {
					method: "POST",
				});
				expect(await reindex.json()).toMatchObject({ queued: true, job: { id: running?.id } });
			}

			const response = await routes.request(`/api/sources/${encodeURIComponent(source.id)}`, { method: "DELETE" });
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ removal: "removed" });
			expect(rows(source.id)).toEqual({ artifacts: 0, entities: 0, chunks: 0 });
			admitDueSources(deps, Date.now() + HOUR_MS);
			await Bun.sleep(600);
			expect(rows(source.id)).toEqual({ artifacts: 0, entities: 0, chunks: 0 });
			expect(tombstones()).toHaveLength(0);
			expect(loadSourcesConfig(agentsDir).sources).toHaveLength(0);
		},
		15_000,
	);

	function stuckRun(write: () => Promise<void>) {
		let release = (): void => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const bridge = (): NativeMemoryBridgeHandle => ({
			syncExisting: async () => {
				await gate;
				await write();
				return 1;
			},
			getLastSyncResult: () => ({ status: "complete", scanned: 1, indexed: 1, rejected: 0, pausedSources: [] }),
			close: async () => {},
		});
		return { bridge, release: () => release() };
	}

	it("reports cleanup as pending until a run that ignores cancellation has been purged", async () => {
		const source = addVault();
		const stuck = stuckRun(async () => {
			getDbAccessor().withWriteTx((db) => {
				db.prepare(
					`INSERT INTO memory_artifacts (agent_id, source_path, source_sha256, source_kind, source_id, session_id,
					 session_token, harness, captured_at, content, updated_at)
					 VALUES ('default', ?, 'hash', 'source_obsidian_markdown', ?, 's', 't', 'obsidian', ?, 'late write', ?)`,
				).run(join(vault, "Late.md"), source.id, new Date().toISOString(), new Date().toISOString());
			});
		});
		const deps = indexDeps(stuck.bridge);
		admitDueSources(deps, Date.now());
		await Bun.sleep(5);

		const response = await app(deps, undefined, 20).request(`/api/sources/${encodeURIComponent(source.id)}`, {
			method: "DELETE",
		});
		expect(await response.json()).toMatchObject({ removal: "cleanup_pending", cleanupPending: true });
		expect(beginSourceMutation(source.id)).toBeUndefined();
		expect(tombstones()).toHaveLength(1);

		stuck.release();
		await waitFor(() => tombstones().length === 0);
		expect(rows(source.id).artifacts).toBe(0);
		const mutation = beginSourceMutation(source.id);
		expect(mutation).toBeFunction();
		mutation?.();
	});

	it("keeps the tombstone when the final purge fails", async () => {
		const source = addVault();
		const stuck = stuckRun(async () => {});
		const deps = indexDeps(stuck.bridge);
		admitDueSources(deps, Date.now());
		await Bun.sleep(5);
		let purges = 0;
		const routes = app(
			deps,
			async () => {
				if (++purges === 2) throw new Error("late purge failure");
				return 0;
			},
			20,
		);
		const response = await routes.request(`/api/sources/${encodeURIComponent(source.id)}`, { method: "DELETE" });
		expect(await response.json()).toMatchObject({ removal: "cleanup_pending" });
		stuck.release();
		await waitFor(() => {
			const mutation = beginSourceMutation(source.id);
			mutation?.();
			return mutation !== undefined;
		});
		expect(purges).toBe(2);
		expect(tombstones()).toHaveLength(1);
		await waitFor(() => clock.waiting() === 1);
		clock.tick();
		await waitFor(() => tombstones().length === 0);
		expect(purges).toBe(3);
	});

	it("does not schedule a source whose removal failed and is waiting for a retry", async () => {
		const source = addVault();
		const deps = indexDeps();
		const failing = app(deps, async () => {
			throw new Error("purge failure");
		});
		const response = await failing.request(`/api/sources/${encodeURIComponent(source.id)}`, { method: "DELETE" });
		expect(response.status).toBe(202);
		expect(loadSourcesConfig(agentsDir).sources).toEqual([]);
		admitDueSources(deps, Date.now() + HOUR_MS);
		await Bun.sleep(400);
		expect(rows(source.id).artifacts).toBe(0);
	});

	it("refuses to add, change, move, or index a source it could not yet take out of the settings", async () => {
		const source = addVault();
		const deps = indexDeps();
		const routes = app(deps);
		const path = `/api/sources/${encodeURIComponent(source.id)}`;
		const send = (url: string, method: string, body: object = {}): Promise<Response> =>
			Promise.resolve(
				routes.request(url, {
					method,
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				}),
			);
		const elsewhere = join(agentsDir, "elsewhere");
		mkdirSync(elsewhere);
		mkdirSync(join(agentsDir, ".daemon"), { recursive: true });
		chmodSync(agentsDir, 0o500);
		try {
			expect((await send(path, "DELETE")).status).toBe(202);
			expect(loadSourcesConfig(agentsDir).sources).toHaveLength(1);
			expect(await (await routes.request("/api/sources")).json()).toMatchObject({ sources: [] });

			const refused = {
				add: () => send("/api/sources/obsidian", "POST", { path: vault, name: "Vault" }),
				change: () => send(path, "PATCH", { name: "Renamed" }),
				move: () => send(path, "PATCH", { root: elsewhere }),
				index: () => send(`${path}/reindex`, "POST"),
				"import a snapshot into": () => send(`${path}/snapshot/import`, "POST"),
			};
			for (const [action, request] of Object.entries(refused)) {
				const response = await request();
				expect([action, response.status, await response.json()]).toEqual([
					action,
					409,
					{ error: "This source is still being removed; retry the removal" },
				]);
			}
			admitDueSources(deps, Date.now() + HOUR_MS);
			await Bun.sleep(50);
			expect(rows(source.id)).toEqual({ artifacts: 0, entities: 0, chunks: 0 });
		} finally {
			chmodSync(agentsDir, 0o700);
		}
		clock.tick();
		await waitFor(() => tombstones().length === 0);
		expect(loadSourcesConfig(agentsDir).sources).toEqual([]);
	});

	async function flaky(fails: (attempt: number) => boolean) {
		const source = addVault();
		const deps = indexDeps();
		admitDueSources(deps, Date.now());
		await waitFor(() => settledRun(source.id));
		const purges = { count: 0 };
		const purge: typeof purgeNativeMemorySourceArtifacts = async (native, agentId) => {
			if (fails(++purges.count)) throw new Error("database is busy");
			return purgeNativeMemorySourceArtifacts(native, agentId);
		};
		const routes = app(deps, purge);
		const path = `/api/sources/${encodeURIComponent(source.id)}`;
		const remove = async (): Promise<number> => (await routes.request(path, { method: "DELETE" })).status;
		const reconnect = async (): Promise<number> =>
			(
				await routes.request("/api/sources/obsidian", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ path: vault, name: "Vault" }),
				})
			).status;
		const listed = async (): Promise<string[]> => {
			const body: unknown = await (await routes.request("/api/sources")).json();
			const sources: unknown = Reflect.get(Object(body), "sources");
			return Array.isArray(sources) ? sources.map((entry) => String(Reflect.get(Object(entry), "name"))) : [];
		};
		return { source, deps, routes, path, purge, purges, remove, reconnect, listed };
	}

	function expectGone(sourceId: string): void {
		expect(tombstones()).toEqual([]);
		expect(rows(sourceId)).toEqual({ artifacts: 0, entities: 0, chunks: 0 });
		expect(loadSourcesConfig(agentsDir).sources).toEqual([]);
	}

	it("finishes a failed removal by itself and logs why it failed (#2699)", async () => {
		const { source, remove } = await flaky((attempt) => attempt === 1);
		const warnings = spyOn(logger, "warn");
		try {
			expect(await remove()).toBe(202);
			expect(warnings).toHaveBeenCalledWith("system", expect.stringContaining(source.id), {
				error: "database is busy",
			});
		} finally {
			warnings.mockRestore();
		}
		clock.tick();
		await waitFor(() => tombstones().length === 0);
		expectGone(source.id);
	});

	it("spaces the attempts of a removal that keeps failing up to a limit (#2699)", async () => {
		const { purges, remove } = await flaky(() => true);
		expect(await remove()).toBe(202);
		for (let attempt = 1; attempt <= 12; attempt++) {
			await waitFor(() => clock.waiting() === 1);
			await Bun.sleep(5);
			expect(purges.count).toBe(attempt);
			clock.tick();
		}
		await waitFor(() => clock.waiting() === 1);
		expect(clock.delays.slice(0, 13)).toEqual([
			1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000, 300_000, 300_000,
		]);
	});

	it("stops retrying at shutdown and keeps the marker for the next start (#2699)", async () => {
		const { purges, remove } = await flaky(() => true);
		expect(await remove()).toBe(202);
		await waitFor(() => clock.waiting() === 1);
		await runs.stop();
		clock.tick();
		await Bun.sleep(50);
		expect(purges.count).toBe(1);
		expect(clock.delays).toHaveLength(1);
		expect(tombstones()).toHaveLength(1);
	});

	it("tries again at once for a second remove without adding a second retry (#2699)", async () => {
		let broken = true;
		const { source, purges, remove } = await flaky(() => broken);
		expect(await remove()).toBe(202);
		expect(await remove()).toBe(202);
		expect(purges.count).toBe(2);
		expect(clock.waiting()).toBe(1);
		broken = false;
		expect(await remove()).toBe(200);
		expectGone(source.id);
		expect(await remove()).toBe(404);
		clock.tick();
		await Bun.sleep(50);
		expect(purges.count).toBe(3);
		expect(clock.waiting()).toBe(0);
	});

	it("leaves a source connected again during the wait to its new generation (#2699)", async () => {
		const { source, path, routes, purges, remove, reconnect, listed } = await flaky((attempt) => attempt === 1);
		expect(await remove()).toBe(202);
		expect(await listed()).toEqual([]);
		expect(await reconnect()).toBe(202);
		await waitFor(() => rows(source.id).artifacts === 3 && settledRun(source.id));
		expect(await listed()).toEqual(["Vault"]);
		clock.tick();
		await Bun.sleep(50);
		expect(purges.count).toBe(1);
		expect(clock.waiting()).toBe(0);
		expect(rows(source.id).artifacts).toBe(3);
		expect(loadSourcesConfig(agentsDir).sources).toHaveLength(1);
		expect(tombstones()).toEqual([]);
		expect(await remove()).toBe(200);
		expect((await routes.request(path, { method: "DELETE" })).status).toBe(404);
		expectGone(source.id);
	});

	it("keeps a source the CLI adds again while its removal waits (#2699)", async () => {
		const { source, purges, remove, listed } = await flaky((attempt) => attempt === 1);
		expect(await remove()).toBe(202);
		const again = addObsidianSource({ root: vault, name: "Added again" }, agentsDir);
		if (again.ok === false) throw new Error(again.error);
		expect(again.created).toBe(true);
		expect(again.source.generation).not.toBe(source.generation);
		expect(await listed()).toEqual(["Added again"]);
		clock.tick();
		await Bun.sleep(50);
		expect(purges.count).toBe(1);
		expect(loadSourcesConfig(agentsDir).sources.map((entry) => entry.name)).toEqual(["Added again"]);
	});

	it("adds a new source when the old one could not yet be taken out of the settings (#2699)", async () => {
		const { source, remove } = await flaky(() => false);
		mkdirSync(join(agentsDir, ".daemon"), { recursive: true });
		chmodSync(agentsDir, 0o500);
		try {
			expect(await remove()).toBe(202);
		} finally {
			chmodSync(agentsDir, 0o700);
		}
		const again = addObsidianSource({ root: vault, name: "Added again" }, agentsDir);
		if (again.ok === false) throw new Error(again.error);
		expect(again.created).toBe(true);
		expect(again.source.generation).not.toBe(source.generation);
		clock.tick();
		await waitFor(() => tombstones().length === 0);
		expect(loadSourcesConfig(agentsDir).sources.map((entry) => entry.name)).toEqual(["Added again"]);
	});

	it("purges the first agent's rows when another agent adds the source again (#2699)", async () => {
		const owned = (agentId: string) => ({ agentId, authorUserId: null, authorCredential: `${agentId}-credential` });
		const artifacts = (sourceId: string, agentId: string): number =>
			getDbAccessor().withReadDb((db) =>
				Number(
					Reflect.get(
						Object(
							db
								.prepare("SELECT COUNT(*) AS n FROM memory_artifacts WHERE source_id = ? AND agent_id = ?")
								.get(sourceId, agentId),
						),
						"n",
					),
				),
			);
		const deps = indexDeps();
		const first = addObsidianSource({ root: vault, name: "Vault", writeIdentity: owned("agent-a") }, agentsDir);
		if (first.ok === false) throw new Error(first.error);
		const sourceId = first.source.id;
		admitDueSources(deps, Date.now());
		await waitFor(() => runs.job("agent-a", sourceId)?.status === "complete");
		expect(artifacts(sourceId, "agent-a")).toBe(3);
		getDbAccessor().withWriteTx((db) => {
			db.prepare(
				`CREATE TRIGGER keep_agent_a BEFORE DELETE ON memory_artifacts WHEN old.agent_id = 'agent-a'
				 BEGIN SELECT RAISE(ABORT, 'purge held back'); END`,
			).run();
		});
		const removal = await removeConfiguredSource({ source: first.source, agentId: "agent-a", agentsDir, runs });
		expect(removal).toMatchObject({ status: "pending" });

		const second = addObsidianSource({ root: vault, name: "Theirs", writeIdentity: owned("agent-b") }, agentsDir);
		if (second.ok === false) throw new Error(second.error);
		admitDueSources(deps, Date.now() + HOUR_MS);
		await waitFor(() => runs.job("agent-b", sourceId)?.status === "complete");
		expect(artifacts(sourceId, "agent-b")).toBe(3);
		expect(artifacts(sourceId, "agent-a")).toBe(3);
		getDbAccessor().withWriteTx((db) => {
			db.prepare("DROP TRIGGER keep_agent_a").run();
		});
		clock.tick();
		await waitFor(() => tombstones().length === 0);
		expect(artifacts(sourceId, "agent-a")).toBe(0);
		expect(artifacts(sourceId, "agent-b")).toBe(3);
		expect(loadSourcesConfig(agentsDir).sources.map((entry) => entry.generation)).toEqual([second.source.generation]);
	});

	function gate() {
		const entered = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		return {
			entered: entered.promise,
			release: (): void => released.resolve(),
			block: (): Promise<void> => {
				entered.resolve();
				return released.promise;
			},
		};
	}

	it("keeps a source the CLI adds again while the old rows are purged (#2699)", async () => {
		const source = addVault();
		const deps = indexDeps();
		const barrier = gate();
		const routes = app(deps, async (native, agentId) => {
			await barrier.block();
			return purgeNativeMemorySourceArtifacts(native, agentId);
		});
		const removal = routes.request(`/api/sources/${encodeURIComponent(source.id)}`, { method: "DELETE" });
		await barrier.entered;
		const again = addObsidianSource({ root: vault, name: "Added again" }, agentsDir);
		if (again.ok === false) throw new Error(again.error);
		admitDueSources(deps, Date.now());
		await Bun.sleep(400);
		expect(rows(source.id).artifacts).toBe(0);
		barrier.release();
		expect(await (await removal).json()).toMatchObject({ removal: "removed" });
		expect(loadSourcesConfig(agentsDir).sources.map((entry) => entry.name)).toEqual(["Added again"]);
		admitDueSources(deps, Date.now() + HOUR_MS);
		await waitFor(() => rows(source.id).artifacts === 3);
	});

	it("answers 409 while an attempt runs and lets shutdown wait for it (#2699)", async () => {
		const source = addVault();
		const barrier = gate();
		let attempts = 0;
		const routes = app(indexDeps(), async () => {
			if (++attempts === 1) throw new Error("database is busy");
			await barrier.block();
			return 0;
		});
		const path = `/api/sources/${encodeURIComponent(source.id)}`;
		expect((await routes.request(path, { method: "DELETE" })).status).toBe(202);
		clock.tick();
		await barrier.entered;
		expect((await routes.request(path, { method: "DELETE" })).status).toBe(409);
		let stopped = false;
		const stopping = runs.stop().then(() => {
			stopped = true;
		});
		await Bun.sleep(50);
		expect(stopped).toBe(false);
		barrier.release();
		await stopping;
		expect(tombstones()).toEqual([]);
	});

	const markers = (): string => join(agentsDir, ".daemon", "source-deletion-tombstones.json");

	it("keeps retrying while the removal marker cannot be read (#2699)", async () => {
		const { source, remove } = await flaky((attempt) => attempt === 1);
		expect(await remove()).toBe(202);
		const warnings = spyOn(logger, "warn");
		chmodSync(markers(), 0o000);
		try {
			clock.tick();
			await waitFor(() => clock.waiting() === 1);
			expect(warnings).toHaveBeenCalledWith("system", expect.stringContaining(source.id), {
				error: expect.stringContaining(markers()),
			});
		} finally {
			chmodSync(markers(), 0o600);
			warnings.mockRestore();
		}
		clock.tick();
		await waitFor(() => tombstones().length === 0);
		expectGone(source.id);
	});

	it("retries a startup sweep that cannot read the removal markers (#2699)", async () => {
		const { source, purge, remove } = await flaky((attempt) => attempt === 1);
		expect(await remove()).toBe(202);
		await runs.stop();
		clock = manualClock();
		runs = new SourceRuns(clock.delay);
		chmodSync(markers(), 0o000);
		try {
			await cleanupSourceDeletionTombstones(agentsDir, purge, runs);
			await waitFor(() => clock.waiting() === 1);
		} finally {
			chmodSync(markers(), 0o600);
		}
		clock.tick();
		await waitFor(() => tombstones().length === 0);
		expectGone(source.id);
	});

	it.each(["is broken", "cannot be read"])(
		"changes nothing and keeps the marker file when it %s (#2699)",
		async (state) => {
			const source = addVault();
			const content = state === "is broken" ? "[{broken" : "[]";
			mkdirSync(join(agentsDir, ".daemon"), { recursive: true });
			writeFileSync(markers(), content);
			if (state === "cannot be read") chmodSync(markers(), 0o000);
			const routes = app(indexDeps());
			try {
				const response = await routes.request(`/api/sources/${encodeURIComponent(source.id)}`, { method: "DELETE" });
				expect(response.status).toBe(500);
				expect(await response.json()).toEqual({ error: expect.stringContaining(markers()) });
				expect(await (await routes.request("/api/sources")).json()).toMatchObject({ sources: [{ id: source.id }] });
			} finally {
				chmodSync(markers(), 0o600);
			}
			expect(readFileSync(markers(), "utf8")).toBe(content);
			expect(loadSourcesConfig(agentsDir).sources).toHaveLength(1);
			expect(clock.delays).toEqual([]);
		},
	);

	it("says nothing changed when the removal marker cannot be written (#2699)", async () => {
		const source = addVault();
		const runtime = join(agentsDir, ".daemon");
		mkdirSync(runtime, { recursive: true });
		const routes = app(indexDeps());
		chmodSync(runtime, 0o500);
		try {
			const response = await routes.request(`/api/sources/${encodeURIComponent(source.id)}`, { method: "DELETE" });
			expect(response.status).toBe(500);
			expect(await response.json()).toEqual({ error: expect.stringContaining("nothing changed") });
		} finally {
			chmodSync(runtime, 0o700);
		}
		expect(loadSourcesConfig(agentsDir).sources).toHaveLength(1);
		expect(clock.delays).toEqual([]);
	});

	it("does not wait for a held settings lock when it retries (#2699)", async () => {
		const source = addVault();
		const lock = join(agentsDir, "sources.json.lock");
		const routes = app(indexDeps());
		mkdirSync(lock);
		const response = await routes.request(`/api/sources/${encodeURIComponent(source.id)}`, { method: "DELETE" });
		expect(response.status).toBe(202);
		const warnings = spyOn(logger, "warn");
		try {
			const started = performance.now();
			clock.tick();
			await waitFor(() => clock.waiting() === 1);
			expect(performance.now() - started).toBeLessThan(2_000);
			expect(warnings).toHaveBeenCalledWith("system", expect.stringContaining(source.id), {
				error: expect.stringContaining(lock),
			});
		} finally {
			warnings.mockRestore();
			rmSync(lock, { recursive: true });
		}
		clock.tick();
		await waitFor(() => tombstones().length === 0);
		expect(loadSourcesConfig(agentsDir).sources).toEqual([]);
	}, 30_000);

	it("finishes one removal at startup while another waits for its run (#2699)", async () => {
		const first = addVault();
		const otherRoot = join(agentsDir, "other");
		mkdirSync(otherRoot);
		writeFileSync(join(otherRoot, "Other.md"), "# Other\n\nOther source artifact.");
		const second = addObsidianSource({ root: otherRoot, name: "Other" }, agentsDir);
		if (second.ok === false) throw new Error(second.error);
		const stuck = stuckRun(async () => {});
		admitDueSources(
			indexDeps((sources, options) =>
				sources[0]?.root === vault ? stuck.bridge() : startNativeMemoryBridge(sources, options),
			),
			Date.now(),
		);
		await waitFor(() => rows(second.source.id).artifacts === 1);
		mkdirSync(join(agentsDir, ".daemon"), { recursive: true });
		writeFileSync(
			markers(),
			JSON.stringify(
				[first, second.source].map((source) => ({
					id: source.name,
					source,
					agentId: "default",
					deletedAt: new Date().toISOString(),
				})),
			),
		);
		const sweep = cleanupSourceDeletionTombstones(agentsDir, undefined, runs);
		try {
			await waitFor(() => rows(second.source.id).artifacts === 0 && tombstones().length === 1);
		} finally {
			stuck.release();
			await sweep;
		}
		expect(tombstones()).toEqual([]);
	});

	it("retries the removal marker when it cannot be cleared (#2699)", async () => {
		const source = addVault();
		const runtime = join(agentsDir, ".daemon");
		let locked = false;
		const routes = app(indexDeps(), async (native, agentId) => {
			if (!locked) chmodSync(runtime, 0o500);
			locked = true;
			return purgeNativeMemorySourceArtifacts(native, agentId);
		});
		try {
			const response = await routes.request(`/api/sources/${encodeURIComponent(source.id)}`, { method: "DELETE" });
			expect(await response.json()).toMatchObject({ removal: "cleanup_pending" });
			expect(tombstones()).toHaveLength(1);
		} finally {
			chmodSync(runtime, 0o700);
		}
		const path = `/api/sources/${encodeURIComponent(source.id)}`;
		expect((await routes.request(path, { method: "DELETE" })).status).toBe(200);
		expectGone(source.id);
		expect((await routes.request(path, { method: "DELETE" })).status).toBe(404);
	});

	it("retries a startup removal that failed (#2699)", async () => {
		let broken = true;
		const { source, purge, remove } = await flaky(() => broken);
		expect(await remove()).toBe(202);
		await runs.stop();
		clock = manualClock();
		runs = new SourceRuns(clock.delay);
		await cleanupSourceDeletionTombstones(agentsDir, purge, runs);
		expect(tombstones()).toHaveLength(1);
		broken = false;
		clock.tick();
		await waitFor(() => tombstones().length === 0);
		expectGone(source.id);
	});
});
