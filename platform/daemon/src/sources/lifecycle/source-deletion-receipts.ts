import { loadSourceRemovals, loadSourcesConfig, type SourceRemovalMarker } from "@signet/core";
import { resolveDaemonAgentId } from "../../agents/identity/agent-id";

export function sourceRemovalGeneration(entry: SourceRemovalMarker): string {
	return entry.source.generation ?? `legacy-receipt:${entry.id}`;
}

export function requireSourcePurgeGeneration(
	workspace: string,
	agentId: string,
	sourceId: string,
	generation: string,
): void {
	const admitted = loadSourceRemovals(workspace).find(
		(entry) =>
			entry.agentId === agentId && entry.source.id === sourceId && sourceRemovalGeneration(entry) === generation,
	);
	if (!admitted) throw new Error("Source deletion generation was not admitted");
	const configured = loadSourcesConfig(workspace).sources.find((source) => source.id === sourceId);
	if (!configured) return;
	const owner = configured.writeIdentity?.agentId;
	const changed =
		configured.generation === admitted.source.generation
			? owner !== undefined && owner !== agentId
			: (owner ?? resolveDaemonAgentId()) === agentId;
	if (changed) {
		throw new Error("Configured source generation changed during deletion");
	}
}
