import { reloadAuthority } from "../auth/organization-mode-transition";
import { getInferenceRouterOrNull } from "../inference/router/router";
import { logger } from "../runtime/logging/logger";
import { loadMemoryConfig, type RuntimeConfigSnapshot } from "./memory-config";
import { ownedRuntimeConfig, reloadRuntimeConfig, type RuntimeConfigHealth } from "./runtime-config-store";

export interface AppliedRuntimeConfig {
	readonly health: RuntimeConfigHealth;
	readonly refreshed: Promise<readonly string[]>;
}

const REFRESH_WAIT_MS = 5_000;

let refreshed: Promise<readonly string[]> = Promise.resolve([]);
let refreshTelemetry: () => Promise<void> = async () => {};

export function registerTelemetryRefresh(refresh: () => Promise<void>): void {
	refreshTelemetry = refresh;
}

export function applyRuntimeConfig(
	workspace: string,
	candidate?: RuntimeConfigSnapshot,
	callerSwitchesMode = false,
): AppliedRuntimeConfig | null {
	const before = ownedRuntimeConfig(workspace);
	const health = reloadRuntimeConfig(workspace, candidate);
	if (health === null) return null;
	if (ownedRuntimeConfig(workspace) !== before) refreshed = refreshDependents(workspace, callerSwitchesMode);
	return { health, refreshed };
}

export function refreshOutcome(pending: Promise<readonly string[]>): Promise<readonly string[]> {
	const { promise, resolve } = Promise.withResolvers<readonly string[]>();
	const timer = setTimeout(() => resolve(["The daemon is still applying this configuration"]), REFRESH_WAIT_MS);
	void pending.then((problems) => {
		clearTimeout(timer);
		resolve(problems);
	});
	return promise;
}

async function refreshDependents(workspace: string, callerSwitchesMode: boolean): Promise<readonly string[]> {
	getInferenceRouterOrNull()?.invalidateConfig();
	const outcomes = await Promise.allSettled([
		callerSwitchesMode ? undefined : refreshAuthority(workspace),
		refreshTelemetry(),
	]);
	return outcomes.flatMap((outcome) => {
		if (outcome.status === "fulfilled") return [];
		const error = outcome.reason instanceof Error ? outcome.reason : new Error(String(outcome.reason));
		logger.error("config", "A configuration change was saved but not fully applied", error);
		return [error.message];
	});
}

async function refreshAuthority(workspace: string): Promise<void> {
	const requested = loadMemoryConfig(workspace).auth.mode;
	const applied = await reloadAuthority();
	if (applied !== null && applied.mode !== requested)
		throw new Error(`Refused auth.mode ${requested}; the daemon keeps running in ${applied.mode} mode`);
}
