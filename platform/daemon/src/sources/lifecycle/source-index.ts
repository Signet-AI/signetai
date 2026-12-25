import { stat } from "node:fs/promises";
import { loadSourcesConfig, markSourceIndexed, type SignetSourceEntry, withWritePrincipal } from "@signet/core";
import { resolveDaemonAgentId } from "../../agents/identity/agent-id";
import { loadMemoryConfig } from "../../config/memory-config";
import { fetchEmbedding } from "../../inference/embeddings/fetch";
import { logger } from "../../runtime/logging/logger";
import {
	recordSourceFreshness,
	recordSourceIndexOperation,
	recordSourceReadiness,
	sourceFailureClass,
	type SourceIndexTelemetryInput,
	trackSourceLifecycleWrite,
} from "../../telemetry/search/source-lifecycle";
import { getActiveTelemetry } from "../../telemetry/usage/telemetry";
import {
	type NativeMemorySource,
	resolveEmbeddingBridgeOptions,
	startNativeMemoryBridge,
} from "../providers/native-memory/provider";
import { isWithin } from "../providers/native-memory/directory";
import { purgeSelectedSourceItems } from "./item-purge";
import { getSourceProvider, type SourceProviderAdapter } from "./provider-registry";
import { sourceItems } from "./purge-tx";
import { isSourceGenerationTombstoned, loadTombstonedSourceGenerations } from "./source-removal";
import {
	failureOf,
	type SourceIndexJob,
	type SourceRun,
	type SourceRunOutcome,
	type SourceRunResult,
	type SourceRuns,
	sourceRuns,
} from "./source-runs";

const FRESHNESS_INTERVAL_MS = 5 * 60 * 1_000;

export interface SourceIndexDeps {
	readonly agentsDir: string;
	readonly runs?: SourceRuns;
	readonly startBridge?: typeof startNativeMemoryBridge;
	readonly recordIndexOperation?: typeof recordSourceIndexOperation;
}

interface SourceIndexInput {
	readonly source: SignetSourceEntry;
	readonly agentId: string;
	readonly background: boolean;
	readonly deps: SourceIndexDeps;
}

type SourceIndexTelemetry = Omit<SourceIndexTelemetryInput, "source" | "agentId" | "durationMs">;

interface SourceIndexed {
	readonly result: SourceRunResult;
	readonly telemetry: SourceIndexTelemetry;
}

export function sourceRunAgent(source: SignetSourceEntry): string {
	return source.writeIdentity?.agentId ?? resolveDaemonAgentId();
}

export function isGatewayTail(source: SignetSourceEntry): boolean {
	return source.kind === "discord" && source.providerSettings?.syncMode === "gateway-tail";
}

export function admitSourceIndex(
	source: SignetSourceEntry,
	deps: SourceIndexDeps,
	background = false,
): SourceIndexJob | undefined {
	const agentId = sourceRunAgent(source);
	return (deps.runs ?? sourceRuns).admit({
		source,
		agentId,
		background,
		execute: (run) =>
			withWritePrincipal(undefined, () => executeSourceIndexJob({ source, agentId, background, deps }, run)),
	});
}

async function executeSourceIndexJob(input: SourceIndexInput, run: SourceRun): Promise<SourceRunOutcome> {
	const startedAt = Date.now();
	const outcome = (indexed: SourceIndexed): SourceRunOutcome => ({
		result: indexed.result,
		report: () =>
			recordTelemetryBestEffort(input.deps.recordIndexOperation ?? recordSourceIndexOperation, {
				source: input.source,
				agentId: input.agentId,
				durationMs: Date.now() - startedAt,
				...indexed.telemetry,
			}),
	});
	try {
		const provider = getSourceProvider(input.source.kind);
		if (!provider) throw new Error(`Unsupported source provider: ${input.source.kind}`);
		if (provider.sync && !input.source.writeIdentity) throw new Error("source_identity_required");
		const history = (input.deps.runs ?? sourceRuns).history(input.agentId, input.source.id);
		if (!history || history.failures > 0)
			await purgeSelectedSourceItems(
				{
					sourceId: input.source.id,
					agentId: input.agentId,
					at: new Date().toISOString(),
					fence: () => !run.signal.aborted,
					vaultRoot: input.source.kind === "obsidian" ? input.source.root : undefined,
				},
				sourceItems.retained(),
			);
		const indexed = await indexSource(provider, input, run);
		if (run.signal.aborted) return outcome(cancelled(run.job()));
		if (indexed.result.status === "complete") markSourceIndexed(input.source.id, undefined, input.deps.agentsDir);
		return outcome(indexed);
	} catch (error) {
		return outcome(run.signal.aborted ? cancelled(run.job()) : failed(run.job(), error));
	}
}

function indexSource(provider: SourceProviderAdapter, input: SourceIndexInput, run: SourceRun): Promise<SourceIndexed> {
	if (provider.sync) return syncProviderSource(provider.sync, input, run);
	if (!provider.toNativeSource) throw new Error(`Source provider has no sync implementation: ${input.source.kind}`);
	return scanVault(provider.toNativeSource(input.source), input, run);
}

async function syncProviderSource(
	sync: NonNullable<SourceProviderAdapter["sync"]>,
	{ source, agentId, deps }: SourceIndexInput,
	run: SourceRun,
): Promise<SourceIndexed> {
	const tail = isGatewayTail(source);
	let freshAt = 0;
	const synced = await sync({
		source,
		agentsDir: deps.agentsDir,
		agentId,
		shouldContinue: () => !run.signal.aborted,
		onProgress: (event) => {
			if (run.signal.aborted) return;
			run.progress(event);
			if (!tail) return;
			if (event.currentPath !== "discord://gateway")
				void trackSourceLifecycleWrite(recordSourceReadiness(source, agentId));
			if (Date.now() - freshAt < FRESHNESS_INTERVAL_MS) return;
			freshAt = Date.now();
			void trackSourceLifecycleWrite(recordSourceFreshness(source, agentId));
		},
	});
	const discovered = Math.max(synced.scanned, synced.indexed);
	const failures = synced.failures.length;
	if (failures === 0)
		return {
			result: { status: "complete", indexed: synced.indexed },
			telemetry: { discovered, accepted: synced.indexed, outcome: "success" },
		};
	const accepted = Math.max(0, synced.indexed - failures);
	return {
		result: {
			status: "error",
			error: `${source.kind} source sync completed with ${failures} failure(s)`,
			indexed: accepted,
		},
		telemetry: {
			discovered,
			accepted,
			failed: failures,
			outcome: accepted > 0 ? "partial" : "failed",
			failureClass: sourceFailureClass(synced.failures[0]),
			searchable: accepted > 0,
		},
	};
}

async function scanVault(
	native: NativeMemorySource,
	{ source, agentId, background, deps }: SourceIndexInput,
	run: SourceRun,
): Promise<SourceIndexed> {
	const memoryCfg = loadMemoryConfig(deps.agentsDir);
	await stat(native.root).catch((error: unknown) => {
		throw new Error(`Vault folder is not available: ${native.root}`, { cause: error });
	});
	const overlapping = overlappingVaults(source, agentId, deps.agentsDir);
	const bridge = (deps.startBridge ?? startNativeMemoryBridge)(
		[{ ...native, writeIdentity: source.writeIdentity, overlapping }],
		{
			agentId,
			pollIntervalMs: 0,
			yieldEveryFiles: 1,
			sourceGraphEnabled: true,
			workerOwnedIndexing: background,
			...resolveEmbeddingBridgeOptions(memoryCfg.embedding, fetchEmbedding),
			onFileIndexed: (event) =>
				run.progress({
					scanned: event.scanned,
					total: event.total,
					indexed: event.changed,
					currentPath: event.filePath,
					statusMessage: event.status,
				}),
		},
	);
	try {
		const indexed = await bridge.syncExisting({ signal: run.signal });
		const paused = bridge.getLastSyncResult().pausedSources.find((entry) => entry.sourceId === source.id);
		if (!paused)
			return {
				result: { status: "complete", indexed },
				telemetry: { discovered: run.job().scanned ?? indexed, accepted: indexed, outcome: "success" },
			};
		const pauseReason = paused.pauseReason ?? "provider_unavailable";
		return {
			result: {
				status: "paused",
				pauseReason,
				resumeFrontier: paused.resumeFrontier,
				scanned: paused.scanned,
				indexed: paused.indexed,
			},
			telemetry: {
				discovered: paused.scanned,
				accepted: paused.indexed,
				outcome: "partial",
				failureClass: pauseReason === "provider_unavailable" ? "network" : "filesystem",
				searchable: paused.indexed > 0,
				updateFreshness: false,
			},
		};
	} finally {
		await bridge.close();
	}
}

function overlappingVaults(
	source: SignetSourceEntry,
	agentId: string,
	agentsDir: string,
): readonly SignetSourceEntry[] {
	const removing = loadTombstonedSourceGenerations(agentsDir);
	return loadSourcesConfig(agentsDir).sources.filter(
		(other) =>
			other.id !== source.id &&
			other.enabled &&
			other.kind === source.kind &&
			sourceRunAgent(other) === agentId &&
			!isSourceGenerationTombstoned(other, removing) &&
			(isWithin(other.root, source.root) || isWithin(source.root, other.root)),
	);
}

function cancelled(job: SourceIndexJob): SourceIndexed {
	return {
		result: { status: "cancelled" },
		telemetry: {
			discovered: job.total ?? job.scanned ?? 0,
			accepted: job.indexed ?? 0,
			outcome: "cancelled",
			failureClass: "cancelled",
			searchable: false,
		},
	};
}

function failed(job: SourceIndexJob, error: unknown): SourceIndexed {
	return {
		result: { status: "error", error: error instanceof Error ? error.message : String(error) },
		telemetry: {
			discovered: job.scanned ?? 0,
			accepted: job.indexed ?? 0,
			failed: 1,
			outcome: "failed",
			failureClass: sourceFailureClass(error),
			searchable: false,
		},
	};
}

async function recordTelemetryBestEffort(
	recordIndexOperation: typeof recordSourceIndexOperation,
	input: SourceIndexTelemetryInput,
): Promise<void> {
	const failure = await failureOf(() => recordIndexOperation(input));
	if (failure === undefined) return;
	logger.error("telemetry", "Source index lifecycle telemetry persistence failed", new Error(failure));
	const telemetry = getActiveTelemetry();
	const properties = { type: "SourceLifecycleTelemetryFailure", operation: "source-index" } as const;
	if (telemetry?.recordDeferred) telemetry.recordDeferred("error.occurred", properties);
	else telemetry?.record("error.occurred", properties);
}
