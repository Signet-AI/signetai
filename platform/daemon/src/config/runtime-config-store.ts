import { logger } from "../runtime/logging/logger";
import { AGENT_CONFIG_FILE } from "@signet/core";
import { parseWorkspaceConfig, routingProblem, type RuntimeConfigSnapshot } from "./memory-config";

export interface RuntimeConfigHealth {
	readonly valid: boolean;
	readonly error: string | null;
}

interface OwnedRuntimeConfig {
	readonly workspace: string;
	readonly snapshot: RuntimeConfigSnapshot;
	readonly health: RuntimeConfigHealth;
}

let owned: OwnedRuntimeConfig | undefined;

export function openRuntimeConfig(workspace: string): RuntimeConfigSnapshot {
	const snapshot = parseWorkspaceConfig(workspace);
	const error = routingProblem(snapshot);
	if (error !== null) logger.error("config", "Started with an invalid inference configuration", new Error(error));
	owned = { workspace, snapshot, health: { valid: error === null, error } };
	return snapshot;
}

function readValidConfig(workspace: string, current: RuntimeConfigSnapshot): RuntimeConfigSnapshot {
	const next = parseWorkspaceConfig(workspace);
	if (next.source === null && current.source !== null) throw new Error(`${AGENT_CONFIG_FILE} is missing`);
	const problem = routingProblem(next);
	if (problem !== null) throw new Error(problem);
	return next;
}

export function reloadRuntimeConfig(workspace: string, candidate?: RuntimeConfigSnapshot): RuntimeConfigHealth | null {
	const current = owned;
	if (current?.workspace !== workspace) return null;
	try {
		const next = candidate ?? readValidConfig(workspace, current.snapshot);
		const snapshot = next.source === current.snapshot.source ? current.snapshot : next;
		owned = { workspace, snapshot, health: { valid: true, error: null } };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		logger.error("config", "Rejected runtime config change; keeping the last valid configuration", new Error(message));
		owned = { ...current, health: { valid: false, error: message } };
	}
	return owned.health;
}

export function ownedRuntimeConfig(workspace: string): RuntimeConfigSnapshot | undefined {
	return owned?.workspace === workspace ? owned.snapshot : undefined;
}

export function runtimeConfigHealth(): RuntimeConfigHealth | null {
	return owned?.health ?? null;
}
