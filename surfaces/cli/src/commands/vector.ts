import { confirm } from "@inquirer/prompts";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolveSqliteJournalConfig, resolveWorkspaceLayout } from "@signet/core";
import type {
	MaintenancePrincipal,
	MaintenanceScope,
	OfflineCoreHost,
	OfflineCoreHostOptions,
	OfflineVectorInspectResponse,
} from "@signet/core-binding";
import chalk from "chalk";
import type { Command } from "commander";
import { openOfflineCoreHost } from "../lib/offline-core.js";
import { cliTarget } from "../lib/organization-target.js";

interface VectorDeps {
	readonly AGENTS_DIR: string;
	readonly signetLogo: () => string;
	readonly daemonOwnsWorkspace: (agentsDir: string) => Promise<boolean>;
}

const principal: MaintenancePrincipal = {
	kind: "workspaceMaintenance",
	operatorId: "cli:migrate-vectors",
	local: true,
};
const scope: MaintenanceScope = { kind: "workspaceBackup", principal };

async function openVectorHost(options: OfflineCoreHostOptions): Promise<OfflineCoreHost> {
	try {
		return await openOfflineCoreHost(options);
	} catch (error) {
		if (
			error instanceof Error &&
			(("code" in error && error.code === "WORKSPACE_LOCK") || error.message.startsWith("WORKSPACE_LOCK:"))
		)
			throw new Error("The workspace lock is owned or unavailable; vector migration refused", { cause: error });
		throw error;
	}
}

async function migrateOffline(host: OfflineCoreHost): Promise<void> {
	await host.initialize(new Date().toISOString());
	const state = await host.call("offline.vectorInspect", { scope });
	const deadline = performance.now() + 300000;
	let generation: number | undefined;
	for (;;) {
		if (performance.now() >= deadline)
			throw new Error("Vector repair paused at its checkpoint; rerun migrate-vectors to resume");
		const result = await host.call("index.admissionRepairStep", {
			requestId: randomUUID(),
			now: new Date().toISOString(),
			scope,
			projection: state.projection,
			store: state.store,
			budget: {
				maxRows: 100,
				maxBytes: 1048576,
				maxWorkUnits: 100000,
				deadlineMs: Math.max(1, Math.min(1000, Math.floor(deadline - performance.now()))),
			},
			...(generation === undefined ? {} : { expectedGeneration: generation }),
		});
		generation = result.generation;
		if (result.phase === "busy" || result.phase === "unavailable" || result.phase === "degraded")
			throw new Error(`Vector repair ${result.phase}`);
		if (result.phase === "ready") {
			if (!result.complete || result.unresolved !== 0)
				throw new Error("Vector repair is partial: source ownership unresolved; BLOB payloads retained");
			return;
		}
		if (result.complete) throw new Error("Vector repair returned an inconsistent completion result");
		await delay(0);
	}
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
				const options = {
					workspace: deps.AGENTS_DIR,
					principal,
					now: new Date().toISOString(),
					networkFilesystem: resolveSqliteJournalConfig({ directory: dirname(layout.database) }).networkFilesystem,
				};
				const preview = await openVectorHost({
					...options,
					access: "read",
					online: opts.dryRun ? "prefer" : "refuse",
				});
				let state: OfflineVectorInspectResponse;
				try {
					state = await preview.call("offline.vectorInspect", { scope });
				} finally {
					await preview.close();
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
				const host = await openVectorHost({
					...options,
					access: "write",
					online: "refuse",
					now: new Date().toISOString(),
				});
				try {
					await migrateOffline(host);
					if (opts.removeZvec) {
						const zvec = join(layout.data, "vectors.zvec");
						if (existsSync(zvec)) rmSync(zvec);
					}
					console.log(chalk.green("  Vector admission partitions verified. Agent and compartment metadata preserved."));
				} finally {
					await host.close();
				}
			},
		);
}
