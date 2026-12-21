import { logger } from "../runtime/logging/logger";
import { parseWorkspaceConfig, type RuntimeConfigSnapshot } from "./memory-config";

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
	owned = { workspace, snapshot, health: { valid: true, error: null } };
	return snapshot;
}

export function reloadRuntimeConfig(workspace: string): RuntimeConfigHealth | null {
	const current = owned;
	if (current?.workspace !== workspace) return null;
	try {
		owned = { workspace, snapshot: parseWorkspaceConfig(workspace), health: { valid: true, error: null } };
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
