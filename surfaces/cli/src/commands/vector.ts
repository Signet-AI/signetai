import { confirm } from "@inquirer/prompts";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	activeVectorSearchTables,
	loadSqliteVec,
	repairVectorAdmissionStepInTx,
	resolveWorkspaceLayout,
	runMigrations,
	type MigrationDb,
} from "@signet/core";
import chalk from "chalk";
import type { Command } from "commander";
import Database from "../sqlite.js";
import { cliTarget } from "../lib/organization-target.js";

interface VectorDeps {
	readonly AGENTS_DIR: string;
	readonly signetLogo: () => string;
	readonly daemonOwnsWorkspace: (agentsDir: string) => Promise<boolean>;
}

function inspect(db: MigrationDb): { partitioned: boolean; count: number } {
	const partitioned = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='vector_shard_repairs'").get());
	const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE name='embeddings'").get();
	const count = exists ? db.prepare("SELECT COUNT(*) n FROM embeddings").get()?.n : 0;
	if (typeof count !== "number") throw new Error("Embedding count unavailable");
	return { partitioned, count };
}

async function migrateOffline(db: MigrationDb): Promise<void> {
	runMigrations(db);
	const active = activeVectorSearchTables(db);
	const dimensions = db.prepare(`SELECT dimensions FROM ${active.embeddings} LIMIT 1`).get()?.dimensions;
	if (typeof dimensions !== "number" || !Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 65536)
		throw new Error("Embedding dimensions unavailable or invalid");
	db.exec(
		`CREATE VIRTUAL TABLE IF NOT EXISTS ${active.projection} USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[${dimensions}] distance_metric=cosine)`,
	);
	const deadline = performance.now() + 300000;
	for (;;) {
		if (performance.now() >= deadline)
			throw new Error("Vector repair paused at its checkpoint; rerun migrate-vectors to resume");
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = repairVectorAdmissionStepInTx(db, active.projection, active.embeddings);
			if (result.phase === "busy" || result.phase === "unavailable") throw new Error(`Vector repair ${result.phase}`);
			db.exec("COMMIT");
			if (result.phase === "ready") break;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
		await delay(0);
	}
	const unresolved = db
		.prepare(
			"SELECT 1 FROM vector_shard_unresolved u CROSS JOIN vector_shard_repairs r ON r.projection=u.projection WHERE u.projection=? AND u.generation=r.active_generation LIMIT 1",
		)
		.get(active.projection);
	if (unresolved) throw new Error("Vector repair is partial: source ownership unresolved; BLOB payloads retained");
}

export function registerVectorCommands(program: Command, deps: VectorDeps): void {
	program
		.command("migrate-vectors")
		.description("Rebuild vector admission partitions offline")
		.option("--keep-blobs", "Compatibility flag; BLOB payloads are always retained for rebuilds")
		.option("--remove-zvec", "Delete vectors.zvec after verified migration")
		.option("--dry-run", "Inspect vector storage without making changes")
		.option("--yes", "Confirm the offline migration without prompting")
		.option("--rollback", "Report rollback support")
		.action(
			async (opts: {
				rollback?: boolean;
				keepBlobs?: boolean;
				removeZvec?: boolean;
				dryRun?: boolean;
				yes?: boolean;
			}) => {
				if (cliTarget()?.remote) throw new Error("Vector migration requires the local offline workspace");
				console.log(deps.signetLogo());
				if (opts.rollback) throw new Error("Vector rollback is not supported; restore a workspace backup instead");
				const layout = resolveWorkspaceLayout(deps.AGENTS_DIR);
				if (!existsSync(layout.database)) throw new Error("No workspace database found");
				if (!opts.dryRun && (await deps.daemonOwnsWorkspace(deps.AGENTS_DIR)))
					throw new Error("The daemon owns this workspace; stop it before offline vector migration");
				const preview = Database(layout.database, { readonly: true });
				let state: ReturnType<typeof inspect>;
				try {
					state = inspect(preview);
				} finally {
					preview.close();
				}
				console.log(
					state.partitioned
						? `  Existing admission partitions; ${state.count} embedding records. Repair resumes through the shard synchronization owner.`
						: `  Legacy vector storage; ${state.count} embedding records.`,
				);
				if (opts.dryRun || state.count === 0) return;
				if (
					!opts.yes &&
					!(await confirm({ message: "Rebuild vector partitions in this offline workspace?", default: false }))
				)
					return;
				const { acquireSingleInstanceLock, releaseSingleInstanceLock } = await import(
					"../../../../platform/daemon/src/runtime/service/single-instance-lock"
				);
				const lock = acquireSingleInstanceLock(join(layout.runtime, "daemon.lock"));
				if (!lock) throw new Error("The workspace lock is owned or unavailable; vector migration refused");
				try {
					const db = Database(layout.database);
					try {
						if (!loadSqliteVec(db)) throw new Error("sqlite-vec extension unavailable");
						await migrateOffline(db);
						if (opts.removeZvec) {
							const zvec = join(layout.data, "vectors.zvec");
							if (existsSync(zvec)) rmSync(zvec);
						}
						console.log(
							chalk.green("  Vector admission partitions verified. Agent and compartment metadata preserved."),
						);
					} finally {
						db.close();
					}
				} finally {
					releaseSingleInstanceLock(lock);
				}
			},
		);
}
