import type { IsolationPrincipal } from "@signet/core-binding";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	attempt,
	loadSourcesConfig,
	normalizeSourceEntry,
	removeSourceIfGeneration,
	resolveWorkspacePath,
	resolveWorkspaceLayout,
	type SignetSourceEntry,
} from "@signet/core";
import { logger } from "../../runtime/logging/logger";
import { removeSourceLifecycleState } from "../../telemetry/search/source-lifecycle";
import { purgeNativeMemorySourceArtifacts } from "../providers/native-memory/provider";
import {
	beginSourceDeletion,
	beginSourceMutation,
	isSourceDeletionInFlight,
	SOURCE_DELETION_IN_PROGRESS_ERROR,
	SOURCE_OPERATION_IN_PROGRESS_ERROR,
} from "./deletion-lock";
import { getSourceProvider } from "./provider-registry";
import { purgeSourceOwnedRows } from "./purge";
import { sourceRunAgent } from "./source-index";
import { failureOf, type SourceRunHold, type SourceRuns, sourceRuns } from "./source-runs";

export const SOURCE_RUN_DRAIN_MS = 10_000;
const SOURCE_REMOVAL_PENDING_ERROR = "This source is still being removed; retry the removal";

export interface SourceRemovalInput {
	readonly principal?: unknown;
	readonly source: SignetSourceEntry;
	readonly agentId: string;
	readonly agentsDir: string;
	readonly runs?: SourceRuns;
	readonly purgeNativeSource?: typeof purgeNativeMemorySourceArtifacts;
	readonly drainMs?: number;
}

export type SourceRemoval =
	| { readonly status: "busy"; readonly error: string }
	| { readonly status: "removed" | "cleanup_pending" | "pending"; readonly purged: number };

interface SourceDeletionTombstone {
	readonly principal?: unknown;
	readonly id: string;
	readonly source: SignetSourceEntry;
	readonly agentId: string;
	readonly deletedAt: string;
}

export async function removeConfiguredSource(input: SourceRemovalInput): Promise<SourceRemoval> {
	const { source, agentId, agentsDir } = input;
	const releaseLease = beginSourceDeletion(source.id);
	if (releaseLease === undefined)
		return {
			status: "busy",
			error: isSourceDeletionInFlight(source.id)
				? SOURCE_DELETION_IN_PROGRESS_ERROR
				: SOURCE_OPERATION_IN_PROGRESS_ERROR,
		};
	const runs = input.runs ?? sourceRuns;
	const runAgent = sourceRunAgent(source);
	const hold = runs.hold(runAgent, source.id);
	const release = (): void => {
		hold.release();
		releaseLease();
	};
	let drained = true;
	try {
		recordTombstone(source, agentId, agentsDir, input.principal);
		drained = await hold.drained(input.drainMs ?? SOURCE_RUN_DRAIN_MS);
		const progress = { purged: 0 };
		const error = await failureOf(() => purgeRemovedSource(input, progress));
		if (error !== undefined) {
			logger.warn("system", `Source deletion deferred for ${source.id}; retry remains available`, { error });
			return { status: "pending", purged: progress.purged };
		}
		if (!drained) return { status: "cleanup_pending", purged: progress.purged };
		runs.forget(runAgent, source.id);
		return { status: (await clearedTombstone(input)) ? "removed" : "cleanup_pending", purged: progress.purged };
	} finally {
		if (drained) release();
		else void finishRemoval(input, runs, hold).finally(release);
	}
}

async function finishRemoval(input: SourceRemovalInput, runs: SourceRuns, hold: SourceRunHold): Promise<void> {
	await hold.settled;
	if (runs.stopping) return;
	const error = await failureOf(() => purgeRemovedSource(input, { purged: 0 }));
	if (error !== undefined) {
		logger.warn("system", `Source deletion finalization failed for source ${input.source.id}; deferring to next boot`, {
			error,
		});
		return;
	}
	runs.forget(sourceRunAgent(input.source), input.source.id);
	await clearedTombstone(input);
}

async function purgeRemovedSource(input: SourceRemovalInput, progress: { purged: number }): Promise<void> {
	const { source, agentId, agentsDir } = input;
	if (!source.generation) throw new Error("Configured source generation is required");
	requireSourcePurgeGeneration(agentsDir, agentId, source.id, source.generation);
	await removeSourceLifecycleState(source, agentId);
	const principal: unknown = input.principal ?? ({ kind: "local" } satisfies IsolationPrincipal);
	progress.purged += await purgeSourceOwnedRows({
		sourceId: source.id,
		agentId,
		admission: { workspace: agentsDir, generation: source.generation, principal },
	});
	const provider = getSourceProvider(source.kind);
	if (provider?.toNativeSource) {
		progress.purged += await (input.purgeNativeSource ?? purgeNativeMemorySourceArtifacts)(
			provider.toNativeSource(source),
			agentId,
		);
	} else if (provider && source.kind === "import") {
		progress.purged += await provider.purge(source, agentId);
	}
	const removed = removeSourceIfGeneration(source.id, source.generation, agentsDir);
	if (!removed.ok) throw new Error(removed.error);
}

export function leaseSourceMutation(sourceId: string, agentsDir: string): (() => void) | { readonly error: string } {
	const release = beginSourceMutation(sourceId);
	if (release === undefined) return { error: SOURCE_OPERATION_IN_PROGRESS_ERROR };
	try {
		const configured = loadSourcesConfig(agentsDir).sources.find((entry) => entry.id === sourceId);
		if (!configured || !isSourceGenerationTombstoned(configured, loadTombstonedSourceGenerations(agentsDir)))
			return release;
	} catch (error) {
		release();
		throw error;
	}
	release();
	return { error: SOURCE_REMOVAL_PENDING_ERROR };
}

export async function cleanupSourceDeletionTombstones(
	agentsDir = resolveWorkspacePath().path,
	purgeNativeSource: typeof purgeNativeMemorySourceArtifacts = purgeNativeMemorySourceArtifacts,
): Promise<void> {
	const tombstones = loadSourceDeletionTombstones(agentsDir);
	if (tombstones.length === 0) return;
	const processed = new Set<string>();
	const releases: Array<() => void> = [];
	try {
		for (const { id, source, agentId, principal } of tombstones) {
			const release = beginSourceDeletion(source.id);
			if (release === undefined) continue;
			releases.push(release);
			const configured = loadSourcesConfig(agentsDir).sources.find((entry) => entry.id === source.id);
			if (configured !== undefined && configured.generation !== source.generation) continue;
			const error = await failureOf(() =>
				purgeRemovedSource({ source, agentId, agentsDir, purgeNativeSource, principal }, { purged: 0 }),
			);
			if (error === undefined) processed.add(id);
			else
				logger.warn(
					"system",
					`Source-deletion tombstone cleanup failed for source ${source.id}; deferring to next boot`,
					{ error },
				);
		}
		saveTombstones(
			loadSourceDeletionTombstones(agentsDir).filter((tombstone) => !processed.has(tombstone.id)),
			agentsDir,
		);
	} finally {
		for (const release of releases) release();
	}
}

export function loadTombstonedSourceGenerations(agentsDir: string, agentId?: string): ReadonlySet<string> {
	return new Set(
		loadSourceDeletionTombstones(agentsDir)
			.filter((tombstone) => agentId === undefined || tombstone.agentId === agentId)
			.map((tombstone) => sourceGenerationKey(tombstone.source))
			.filter((generation): generation is string => generation !== undefined),
	);
}

export function isSourceGenerationTombstoned(source: SignetSourceEntry, generations: ReadonlySet<string>): boolean {
	const key = sourceGenerationKey(source);
	return key !== undefined && generations.has(key);
}

function sourceGenerationKey(source: SignetSourceEntry): string | undefined {
	return source.generation === undefined ? undefined : `${source.id}\u0000${source.generation}`;
}

function recordTombstone(source: SignetSourceEntry, agentId: string, agentsDir: string, principal: unknown): void {
	saveTombstones(
		[
			...withoutTombstone(source, agentId, agentsDir),
			{ id: randomUUID(), source, agentId, deletedAt: new Date().toISOString(), principal },
		],
		agentsDir,
	);
}

async function clearedTombstone({ source, agentId, agentsDir }: SourceRemovalInput): Promise<boolean> {
	const error = await failureOf(() => saveTombstones(withoutTombstone(source, agentId, agentsDir), agentsDir));
	if (error !== undefined)
		logger.warn("system", `Source deletion completed for ${source.id}; cleanup marker remains for retry`, { error });
	return error === undefined;
}

function withoutTombstone(
	source: SignetSourceEntry,
	agentId: string,
	agentsDir: string,
): readonly SourceDeletionTombstone[] {
	return loadSourceDeletionTombstones(agentsDir).filter(
		(entry) =>
			entry.source.id !== source.id || entry.agentId !== agentId || entry.source.generation !== source.generation,
	);
}

function loadSourceDeletionTombstones(agentsDir: string): readonly SourceDeletionTombstone[] {
	const path = tombstonesPath(agentsDir);
	if (!existsSync(path)) return [];
	const parsed = attempt((): unknown => JSON.parse(readFileSync(path, "utf8")));
	return Array.isArray(parsed)
		? parsed.filter(isSourceDeletionTombstone).map((entry) => {
				if (entry.source.generation) return entry;
				const source =
					typeof entry.source.createdAt === "string" && typeof entry.source.updatedAt === "string"
						? normalizeSourceEntry(entry.source)
						: { ...entry.source, generation: `legacy-receipt:${entry.id}` };
				return { ...entry, source };
			})
		: [];
}

function saveTombstones(tombstones: readonly SourceDeletionTombstone[], agentsDir: string): void {
	const path = tombstonesPath(agentsDir);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
	writeFileSync(tmp, `${JSON.stringify(tombstones, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}

export function requireSourcePurgeGeneration(
	workspace: string,
	agentId: string,
	sourceId: string,
	generation: string,
): void {
	const admitted = loadSourceDeletionTombstones(workspace).some(
		(entry) => entry.agentId === agentId && entry.source.id === sourceId && entry.source.generation === generation,
	);
	if (!admitted) throw new Error("Source deletion generation was not admitted");
	const configured = loadSourcesConfig(workspace).sources.find((source) => source.id === sourceId);
	if (
		configured &&
		(configured.generation !== generation || (configured.writeIdentity && configured.writeIdentity.agentId !== agentId))
	) {
		throw new Error("Configured source generation changed during deletion");
	}
}

function tombstonesPath(agentsDir: string): string {
	return join(resolveWorkspaceLayout(agentsDir).runtime, "source-deletion-tombstones.json");
}

function isSourceDeletionTombstone(value: unknown): value is SourceDeletionTombstone {
	if (typeof value !== "object" || value === null) return false;
	const source: unknown = Reflect.get(value, "source");
	if (typeof source !== "object" || source === null) return false;
	return [
		Reflect.get(value, "id"),
		Reflect.get(value, "agentId"),
		Reflect.get(value, "deletedAt"),
		Reflect.get(source, "id"),
		Reflect.get(source, "kind"),
	].every((field) => typeof field === "string");
}
