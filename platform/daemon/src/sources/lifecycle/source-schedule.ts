import { loadSourcesConfig, type SignetSourceEntry } from "@signet/core";
import { logger } from "../../runtime/logging/logger";
import { admitSourceIndex, type SourceIndexDeps, sourceRunAgent } from "./source-index";
import { isSourceGenerationTombstoned, loadTombstonedSourceGenerations } from "./source-removal";
import { type SourceRunHistory, sourceRuns } from "./source-runs";

const TICK_MS = 5_000;
const MAX_BACKOFF = 12;
const RESYNC_INTERVAL_MS: ReadonlyMap<SignetSourceEntry["kind"], number> = new Map([["obsidian", 10_000]]);

export function startSourceSchedule(deps: SourceIndexDeps, tickMs = TICK_MS): () => void {
	const tick = (): void => {
		try {
			admitDueSources(deps, Date.now());
		} catch (error) {
			logger.warn("watcher", "Failed scheduling configured sources", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	tick();
	const timer = setInterval(tick, tickMs);
	timer.unref?.();
	return () => clearInterval(timer);
}

export function admitDueSources(deps: SourceIndexDeps, now: number): void {
	const removing = loadTombstonedSourceGenerations(deps.agentsDir);
	const runs = deps.runs ?? sourceRuns;
	for (const source of loadSourcesConfig(deps.agentsDir).sources) {
		if (!source.enabled || isSourceGenerationTombstoned(source, removing)) continue;
		if (sourceDue(source, runs.history(sourceRunAgent(source), source.id), now)) admitSourceIndex(source, deps, true);
	}
}

function sourceDue(source: SignetSourceEntry, history: SourceRunHistory | undefined, now: number): boolean {
	const interval = RESYNC_INTERVAL_MS.get(source.kind);
	if (interval === undefined) return false;
	if (!history) return true;
	return now - history.settledAt >= interval * Math.min(2 ** history.failures, MAX_BACKOFF);
}
