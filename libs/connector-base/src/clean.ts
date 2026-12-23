import { attempt } from "@signet/core/attempt";
import { isJsonObject } from "./config";

export type CleanConfig = (text: string) => string | null;

type JsonObject = Record<string, unknown>;

export function isSignetMcpServer(value: unknown): boolean {
	return isJsonObject(value) && /signet|"connector","mcp"|:3850\/mcp/i.test(JSON.stringify(value));
}

export function cleanJson(text: string, edit: (config: JsonObject) => JsonObject): string | null {
	const config: unknown = attempt(() => JSON.parse(text));
	if (!isJsonObject(config)) return null;
	const cleaned = edit(config);
	return JSON.stringify(cleaned) === JSON.stringify(config) ? text : `${JSON.stringify(cleaned, null, 2)}\n`;
}

export function withoutMcpServer(text: string): string | null {
	return cleanJson(text, (config) => {
		if (!isJsonObject(config.mcpServers) || !isSignetMcpServer(config.mcpServers.signet)) return config;
		const { signet: _signet, ...mcpServers } = config.mcpServers;
		const { mcpServers: _mcpServers, ...rest } = config;
		return Object.keys(mcpServers).length === 0 ? rest : { ...config, mcpServers };
	});
}
