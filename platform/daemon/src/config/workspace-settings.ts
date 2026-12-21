import { parseHarnessList, resolveIdentityModeFromConfig, type ResolvedIdentityMode } from "@signet/core";
import { readRuntimeConfig } from "./memory-config";

export interface ConfiguredAgent {
	readonly name?: string;
	readonly description?: string;
	readonly created?: string;
}

function record(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function configuredHarnesses(workspace: string): readonly string[] {
	return parseHarnessList(readRuntimeConfig(workspace).yaml.harnesses);
}

export function configuredIdentityMode(workspace: string): ResolvedIdentityMode {
	return resolveIdentityModeFromConfig(readRuntimeConfig(workspace).yaml);
}

export function configuredAgent(workspace: string): ConfiguredAgent {
	const agent = record(readRuntimeConfig(workspace).yaml.agent);
	const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
	return {
		name: text(agent.name),
		description: text(agent.description),
		created: agent.created === undefined || agent.created === null ? undefined : String(agent.created),
	};
}
