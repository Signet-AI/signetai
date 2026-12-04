import { BlockList, isIP } from "node:net";

export const NETWORK_MODES = ["localhost", "tailscale"] as const;
export type NetworkMode = (typeof NETWORK_MODES)[number];
export const LOOPBACK_HOST = "127.0.0.1";

export function normalizeLoopbackHost(host: string): string {
	const normalized = host
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	return normalized === "localhost" || normalized === "::1" || normalized === "0:0:0:0:0:0:0:1" ? LOOPBACK_HOST : host;
}

const LOCAL_BINDS = new Set([LOOPBACK_HOST, "localhost", "::1", "::ffff:127.0.0.1"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export const PUBLIC_URL_RULE =
	"Public URL must be an HTTPS origin without a path, query, fragment, or credentials; HTTP is allowed only for a loopback host";

function hasControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

export function normalizePublicUrl(raw: string): string | null {
	if (/[?#]/.test(raw) || hasControlCharacter(raw) || !URL.canParse(raw)) return null;
	const url = new URL(raw);
	if (url.username || url.password || url.pathname !== "/" || url.port === "0") return null;
	const loopback = url.hostname === "localhost" || url.hostname === LOOPBACK_HOST || url.hostname === "[::1]";
	if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
	return url.origin;
}

export function normalizeNetworkMode(value: unknown): NetworkMode | null {
	return value === "localhost" || value === "tailscale" ? value : null;
}

export function readNetworkMode(raw: unknown): NetworkMode {
	if (!isRecord(raw)) return "localhost";
	if (!isRecord(raw.network)) return "localhost";
	return normalizeNetworkMode(raw.network.mode) ?? "localhost";
}

export function networkModeFromBindHost(bind: string): NetworkMode {
	return LOCAL_BINDS.has(bind.trim().toLowerCase()) ? "localhost" : "tailscale";
}

export function resolveNetworkBinding(mode: NetworkMode): {
	readonly host: string;
	readonly bind: string;
} {
	if (mode === "tailscale") {
		return {
			host: LOOPBACK_HOST,
			bind: "0.0.0.0",
		};
	}

	return {
		host: LOOPBACK_HOST,
		bind: LOOPBACK_HOST,
	};
}

export type ListenStatus = "loopback" | "tailnet" | "open" | "unavailable" | "refused";

export interface ListenPlan {
	readonly addresses: readonly string[];
	readonly status: ListenStatus;
	readonly reason: string | null;
}

export interface ListenInterface {
	readonly address: string;
	readonly internal: boolean;
}

export interface ListenInput {
	readonly mode: NetworkMode;
	readonly bind: string | null;
	readonly authMode: string;
	readonly interfaces: Readonly<Record<string, readonly ListenInterface[] | undefined>>;
}

const tailnetRanges = new BlockList();
tailnetRanges.addSubnet("100.64.0.0", 10, "ipv4");
tailnetRanges.addSubnet("fd7a:115c:a1e0::", 48, "ipv6");

export function isTailnetAddress(address: string): boolean {
	const family = isIP(address);
	return family !== 0 && tailnetRanges.check(address, family === 4 ? "ipv4" : "ipv6");
}

export function isLoopbackBind(bind: string): boolean {
	return LOCAL_BINDS.has(bind.trim().toLowerCase());
}

export function planListenAddresses(input: ListenInput): ListenPlan {
	const bind = input.bind === null ? null : normalizeLoopbackHost(input.bind);
	if (bind !== null && isLoopbackBind(bind)) return { addresses: [bind], status: "loopback", reason: null };
	if (bind === null && input.mode === "localhost")
		return { addresses: [LOOPBACK_HOST], status: "loopback", reason: null };
	if (bind === null && input.authMode === "team") {
		const tailnet = [
			...new Set(
				Object.values(input.interfaces).flatMap((entries) =>
					(entries ?? [])
						.filter((entry) => !entry.internal && isTailnetAddress(entry.address))
						.map((entry) => entry.address),
				),
			),
		].sort();
		if (!tailnet.length) return { addresses: [LOOPBACK_HOST], status: "unavailable", reason: "no_tailnet_address" };
		return { addresses: [LOOPBACK_HOST, ...tailnet], status: "tailnet", reason: null };
	}
	if (input.authMode !== "team")
		return { addresses: [LOOPBACK_HOST], status: "refused", reason: `auth_mode_${input.authMode}` };
	return { addresses: [bind ?? "0.0.0.0"], status: "open", reason: null };
}
