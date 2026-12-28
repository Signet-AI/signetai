import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { attempt, loadSourcesConfig, resolveWorkspaceLayout, type SignetSourceEntry } from "@signet/core";

export interface SourceDeletionTombstone {
	readonly principal?: unknown;
	readonly id: string;
	readonly source: SignetSourceEntry;
	readonly agentId: string;
	readonly deletedAt: string;
}

export function loadSourceDeletionTombstones(agentsDir: string): readonly SourceDeletionTombstone[] {
	const path = tombstonesPath(agentsDir);
	if (!existsSync(path)) return [];
	const parsed = attempt((): unknown => JSON.parse(readFileSync(path, "utf8")));
	return Array.isArray(parsed)
		? parsed.filter(isSourceDeletionTombstone).map((entry) => {
				if (entry.source.generation) return entry;
				return { ...entry, source: { ...entry.source, generation: `legacy-receipt:${entry.id}` } };
			})
		: [];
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

export function tombstonesPath(agentsDir: string): string {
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
