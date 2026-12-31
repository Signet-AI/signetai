import { readFileSync } from "node:fs";
import {
	type NetworkMode,
	networkModeFromBindHost,
	normalizeLoopbackHost,
	parseSimpleYaml,
	readNetworkMode,
	resolveAgentConfigFile,
	resolveNetworkBinding,
} from "@signet/core";

export interface DaemonNetworkInfo {
	readonly bindHost?: string | null;
	readonly networkMode?: string | null;
	readonly binding?: unknown;
}

function listenAddresses(info: DaemonNetworkInfo | NetworkMode | null | undefined): readonly string[] {
	if (typeof info !== "object" || info === null) return [];
	const binding = info.binding;
	if (typeof binding !== "object" || binding === null || !("addresses" in binding)) return [];
	const addresses = binding.addresses;
	return Array.isArray(addresses) ? addresses.filter((entry): entry is string => typeof entry === "string") : [];
}

function readEnv(value: string | undefined): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : null;
}

export function readConfiguredNetworkMode(dir: string): NetworkMode {
	const path = resolveAgentConfigFile(dir);
	if (path === null) return "localhost";
	try {
		return readNetworkMode(parseSimpleYaml(readFileSync(path, "utf8")));
	} catch {
		return "localhost";
	}
}

export function resolveDaemonNetwork(
	dir: string,
	env: Record<string, string | undefined>,
): {
	readonly host: string;
	readonly bind: string;
	readonly mode: NetworkMode;
} {
	const cfg = resolveNetworkBinding(readConfiguredNetworkMode(dir));
	const host = normalizeLoopbackHost(readEnv(env.SIGNET_HOST) ?? cfg.host);
	const bind = normalizeLoopbackHost(readEnv(env.SIGNET_BIND) ?? (readEnv(env.SIGNET_HOST) ? host : cfg.bind));

	return {
		host,
		bind,
		mode: networkModeFromBindHost(bind),
	};
}

export function daemonAccessLines(url: string, info?: DaemonNetworkInfo | NetworkMode | null): string[] {
	const mode =
		typeof info === "string"
			? info
			: typeof info?.networkMode === "string"
				? info.networkMode === "tailscale"
					? "tailscale"
					: "localhost"
				: info?.bindHost
					? networkModeFromBindHost(info.bindHost)
					: "localhost";

	const lines = [`Dashboard: ${url}`];
	const { hostname, port, protocol } = new URL(url);
	if (mode === "tailscale" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname)) {
		const addresses = listenAddresses(info);
		const listened = port || (protocol === "https:" ? "443" : "80");
		lines.push(
			addresses.length
				? `Tailnet: this machine's Tailscale IP on port ${listened} (listening on ${addresses.join(", ")})`
				: `Tailnet: this machine's Tailscale IP on port ${listened}`,
		);
	}
	return lines;
}
