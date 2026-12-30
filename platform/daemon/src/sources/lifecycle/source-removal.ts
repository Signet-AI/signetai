import type { IsolationPrincipal } from "@signet/core-binding";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	attempt,
	getSourceRemovalsPath,
	loadSourceRemovals,
	loadSourcesConfig,
	removeSourceIfGeneration,
	resolveWorkspacePath,
	type SignetSourceEntry,
	type SourceRemovalMarker,
	type SourceRemoval as SourceRemovalStatus,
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
import { sourceRemovalGeneration } from "./source-deletion-receipts";
import { sourceRunAgent } from "./source-index";
import { failureOf, type SourceRunHold, type SourceRuns, sourceRuns } from "./source-runs";

export const SOURCE_RUN_DRAIN_MS = 10_000;
const RETRY_FIRST_MS = 1_000;
const RETRY_MAX_MS = 5 * 60_000;
const retrying = new Set<string>();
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
	| { readonly status: "busy" | "failed"; readonly error: string }
	| { readonly status: SourceRemovalStatus; readonly purged: number };

export async function removeConfiguredSource(input: SourceRemovalInput): Promise<SourceRemoval> {
	const { source } = input;
	const releaseLease = beginSourceDeletion(source.id);
	if (releaseLease === undefined)
		return {
			status: "busy",
			error: isSourceDeletionInFlight(source.id)
				? SOURCE_DELETION_IN_PROGRESS_ERROR
				: SOURCE_OPERATION_IN_PROGRESS_ERROR,
		};
	const unrecorded = await failureOf(() => recordTombstone(input));
	if (unrecorded !== undefined) {
		releaseLease();
		return { status: "failed", error: `The removal was not started and nothing changed. ${unrecorded}` };
	}
	const runs = input.runs ?? sourceRuns;
	const runAgent = sourceRunAgent(source);
	const hold = runs.hold(runAgent, source.id);
	const progress: { purged: number; status: SourceRemovalStatus } = { purged: 0, status: "pending" };
	let drained = true;
	try {
		const unconfigured = await failureOf(() => removeFromConfig(input, true));
		drained = await hold.drained(input.drainMs ?? SOURCE_RUN_DRAIN_MS);
		const error =
			unconfigured ??
			(await failureOf(async () => {
				await purgeRemovedSource(input, progress);
				progress.status = "cleanup_pending";
				if (!drained) return;
				runs.forget(runAgent, source.id);
				clearTombstone(input);
				progress.status = "removed";
			}));
		if (error !== undefined) warnRemovalFailed(source.id, error);
		return { status: progress.status, purged: progress.purged };
	} finally {
		if (!drained)
			void attemptRemoval(input, runs, releaseLease, hold).then((finished) => {
				if (!finished) return retryRemoval(input, runs);
			});
		else {
			hold.release();
			releaseLease();
			if (progress.status !== "removed") void retryRemoval(input, runs);
		}
	}
}

async function attemptRemoval(
	input: SourceRemovalInput,
	runs: SourceRuns,
	releaseLease: () => void,
	held?: SourceRunHold,
): Promise<boolean> {
	const { source } = input;
	let hold = held;
	try {
		const error = await failureOf(async () => {
			await hold?.settled;
			if (runs.stopping || !clearUnlessOutstanding(input)) return;
			removeFromConfig(input, false);
			hold ??= runs.hold(sourceRunAgent(source), source.id);
			await hold.settled;
			if (runs.stopping) return;
			await purgeRemovedSource(input, { purged: 0 });
			runs.forget(sourceRunAgent(source), source.id);
			clearTombstone(input);
		});
		if (error === undefined) return true;
		warnRemovalFailed(source.id, error);
		return false;
	} finally {
		hold?.release();
		releaseLease();
	}
}

async function retryRemoval(input: SourceRemovalInput, runs: SourceRuns): Promise<void> {
	const { source, agentId, agentsDir } = input;
	await retryUntilDone(runs, JSON.stringify([agentsDir, agentId, source.id, source.generation]), async () => {
		const releaseLease = beginSourceDeletion(source.id);
		return releaseLease !== undefined && (await attemptRemoval(input, runs, releaseLease));
	});
}

async function retryUntilDone(runs: SourceRuns, key: string, done: () => Promise<boolean>): Promise<void> {
	if (retrying.has(key)) return;
	retrying.add(key);
	try {
		for (let ms = RETRY_FIRST_MS; await runs.wait(ms); ms = Math.min(ms * 2, RETRY_MAX_MS)) if (await done()) return;
	} finally {
		retrying.delete(key);
	}
}

function clearUnlessOutstanding(input: SourceRemovalInput): boolean {
	const { source, agentId, agentsDir } = input;
	if (!loadSourceRemovals(agentsDir).some((entry) => isTombstoneFor(entry, source, agentId))) return false;
	const configured = loadSourcesConfig(agentsDir).sources.find((entry) => entry.id === source.id);
	if (!configured || configured.generation === source.generation || sourceRunAgent(configured) !== agentId) return true;
	clearTombstone(input);
	return false;
}

function warnRemovalFailed(sourceId: string, error: string): void {
	logger.warn("system", `Source deletion failed for ${sourceId}; the daemon will retry it`, { error });
}

function removeFromConfig({ source, agentsDir }: SourceRemovalInput, wait: boolean): void {
	const configured = loadSourcesConfig(agentsDir).sources.find((entry) => entry.id === source.id);
	if (!configured || configured.generation !== source.generation) return;
	const removed = removeSourceIfGeneration(source.id, source.generation, agentsDir, { wait });
	if (!removed.ok) throw new Error(removed.error);
}

async function purgeRemovedSource(input: SourceRemovalInput, progress: { purged: number }): Promise<void> {
	const { source, agentId, agentsDir } = input;
	const receipt = loadSourceRemovals(agentsDir).find((entry) => isTombstoneFor(entry, source, agentId));
	if (!receipt) throw new Error("Source deletion generation was not admitted");
	const principal: unknown = input.principal ?? ({ kind: "local" } satisfies IsolationPrincipal);
	await removeSourceLifecycleState(source, agentId);
	progress.purged += await purgeSourceOwnedRows(
		{
			sourceId: source.id,
			agentId,
			admission: { workspace: agentsDir, generation: sourceRemovalGeneration(receipt), principal },
		},
		source,
	);
	const provider = getSourceProvider(source.kind);
	if (provider?.toNativeSource)
		progress.purged += await (input.purgeNativeSource ?? purgeNativeMemorySourceArtifacts)(
			provider.toNativeSource(source),
			agentId,
		);
	else if (provider && source.kind === "import") progress.purged += await provider.purge(source, agentId, principal);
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
	runs: SourceRuns = sourceRuns,
): Promise<void> {
	const sweep = async (): Promise<boolean> => {
		const unreadable = await failureOf(() =>
			Promise.all(
				loadSourceRemovals(agentsDir).map(async ({ source, agentId, principal }) => {
					const input = { source, agentId, agentsDir, purgeNativeSource, principal };
					const releaseLease = beginSourceDeletion(source.id);
					if (!releaseLease || !(await attemptRemoval(input, runs, releaseLease))) void retryRemoval(input, runs);
				}),
			),
		);
		if (unreadable !== undefined)
			logger.warn("system", "Source removals could not be read; the daemon will retry", { error: unreadable });
		return unreadable === undefined;
	};
	if (!(await sweep())) void retryUntilDone(runs, agentsDir, sweep);
}

export function loadTombstonedSourceGenerations(agentsDir: string, agentId?: string): ReadonlySet<string> {
	return new Set(
		(attempt(() => loadSourceRemovals(agentsDir)) ?? [])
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

function recordTombstone({ source, agentId, agentsDir, principal }: SourceRemovalInput): void {
	const tombstones = loadSourceRemovals(agentsDir);
	if (tombstones.some((entry) => isTombstoneFor(entry, source, agentId))) return;
	const added = { id: randomUUID(), source, agentId, deletedAt: new Date().toISOString(), principal };
	saveTombstones([...tombstones, added], agentsDir);
}

function clearTombstone({ source, agentId, agentsDir }: SourceRemovalInput): void {
	const kept = loadSourceRemovals(agentsDir).filter((entry) => !isTombstoneFor(entry, source, agentId));
	saveTombstones(kept, agentsDir);
}

function isTombstoneFor(entry: SourceRemovalMarker, source: SignetSourceEntry, agentId: string): boolean {
	return entry.source.id === source.id && entry.agentId === agentId && entry.source.generation === source.generation;
}

function saveTombstones(tombstones: readonly SourceRemovalMarker[], agentsDir: string): void {
	const path = getSourceRemovalsPath(agentsDir);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
	writeFileSync(tmp, `${JSON.stringify(tombstones, null, 2)}\n`, "utf8");
	renameSync(tmp, path);
}
