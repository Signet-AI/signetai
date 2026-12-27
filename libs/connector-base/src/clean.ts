import { attempt } from "@signet/core/attempt";
import { isJsonObject } from "./config";
import { SIGNET_MCP_STDIO_WORKER_ENV, readMcpLauncher } from "./launcher";

export type CleanConfig = (text: string, original?: string) => string | null;

type JsonObject = Record<string, unknown>;

export function valueAfter(line: string, ...tokens: readonly string[]): string | undefined {
	let rest = line;
	for (const token of tokens) {
		rest = rest.trimStart();
		if (!rest.startsWith(token)) return undefined;
		rest = rest.slice(token.length);
	}
	const value = rest.trimStart();
	return /[\n\r\u2028\u2029]/.test(value) ? undefined : value;
}

export function isSignetMcpServer(value: unknown): boolean {
	if (!isJsonObject(value)) return false;
	if (typeof value.url === "string") {
		const headers = JSON.stringify(value.headers ?? value.http_headers ?? {});
		return /:3850\/mcp$/.test(value.url) || (/\/mcp$/.test(value.url) && /sig_sk_|\.signet-api-key/.test(headers));
	}
	const [command, ...args] = Array.isArray(value.command)
		? value.command
		: [value.command, ...(Array.isArray(value.args) ? value.args : [])];
	const env = value.env ?? value.environment;
	return (
		readMcpLauncher({ command, args, env }) !== undefined ||
		(args.length >= 3 && args.at(-3) === "connector" && args.at(-2) === "mcp") ||
		(isJsonObject(env) && env[SIGNET_MCP_STDIO_WORKER_ENV] === "1") ||
		(args.length === 1 && /[\\/]bin[\\/]mcp-stdio\.js$/.test(String(args[0])))
	);
}

export function restoreMcpServer(servers: JsonObject, original: unknown): JsonObject {
	if (!isSignetMcpServer(servers.signet)) return servers;
	const mine = isJsonObject(original) ? original.signet : undefined;
	if (mine !== undefined && !isSignetMcpServer(mine)) return { ...servers, signet: mine };
	const { signet: _signet, ...rest } = servers;
	return rest;
}

export function cleanJson(text: string, edit: (config: JsonObject) => JsonObject): string | null {
	const config: unknown = attempt(() => JSON.parse(text));
	if (!isJsonObject(config)) return null;
	const cleaned = edit(config);
	return JSON.stringify(cleaned) === JSON.stringify(config) ? text : `${JSON.stringify(cleaned, null, 2)}\n`;
}

export function withoutMcpServer(text: string, original = ""): string | null {
	return cleanJson(text, (config) => {
		if (!isJsonObject(config.mcpServers)) return config;
		const before: unknown = attempt(() => JSON.parse(original));
		const mcpServers = restoreMcpServer(config.mcpServers, isJsonObject(before) ? before.mcpServers : undefined);
		if (mcpServers === config.mcpServers) return config;
		const { mcpServers: _mcpServers, ...rest } = config;
		return Object.keys(mcpServers).length === 0 ? rest : { ...config, mcpServers };
	});
}
