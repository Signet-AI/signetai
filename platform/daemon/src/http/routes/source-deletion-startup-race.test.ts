import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addObsidianSource, loadSourcesConfig, type SignetSourceEntry } from "@signet/core";
import { Hono } from "hono";
import { parseAuthConfig } from "../../auth/config";
import { createIdentityMiddleware } from "../../auth/identity-middleware";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { beginSourceMutation } from "../../sources/lifecycle/deletion-lock";
import type { SourceIndexDeps } from "../../sources/lifecycle/source-index";
import { cleanupSourceDeletionTombstones } from "../../sources/lifecycle/source-removal";
import { SourceRuns } from "../../sources/lifecycle/source-runs";
import { admitDueSources } from "../../sources/lifecycle/source-schedule";
import {
	type NativeMemoryBridgeHandle,
	purgeNativeMemorySourceArtifacts,
	startNativeMemoryBridge,
} from "../../sources/providers/native-memory/provider";
import { registerSourcesRoutes } from "./sources-routes";

const HOUR_MS = 60 * 60 * 1_000;

describe("removing a source while it is being indexed", () => {
	let agentsDir = "";
	let vault = "";
	let previousSignetPath: string | undefined;
	let previousSignetAgentId: string | undefined;
	let runs = new SourceRuns();

	beforeEach(async () => {
		runs = new SourceRuns();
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
	});

	it("does not schedule a source whose removal failed and is waiting for a retry", async () => {
		const source = addVault();
		const deps = indexDeps();
		const failing = app(deps, async () => {
			throw new Error("purge failure");
		});
		const response = await failing.request(`/api/sources/${encodeURIComponent(source.id)}`, { method: "DELETE" });
		expect(response.status).toBe(202);
		expect(loadSourcesConfig(agentsDir).sources).toHaveLength(1);
		admitDueSources(deps, Date.now() + HOUR_MS);
		await Bun.sleep(400);
		expect(rows(source.id).artifacts).toBe(0);
	});

	it("refuses to add, change, move, or index a source until its failed removal is retried", async () => {
		const source = addVault();
		const deps = indexDeps();
		let broken = true;
		const routes = app(deps, async (native, agentId) => {
			if (broken) throw new Error("database is busy");
			return purgeNativeMemorySourceArtifacts(native, agentId);
		});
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
		expect((await send(path, "DELETE")).status).toBe(202);
		expect(tombstones()).toHaveLength(1);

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

		broken = false;
		const retried = await send(path, "DELETE");
		expect(await retried.json()).toMatchObject({ removal: "removed" });
		expect(tombstones()).toEqual([]);
		const added = await send("/api/sources/obsidian", "POST", { path: vault, name: "Vault" });
		expect(added.status).toBe(202);
		expect(loadSourcesConfig(agentsDir).sources[0]?.generation).not.toBe(source.generation);
		await waitFor(() => settledRun(source.id));
		await cleanupSourceDeletionTombstones(agentsDir);
		expect(rows(source.id).artifacts).toBe(3);
	});
});
