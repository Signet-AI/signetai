import { attempt, type DaemonHealthState, type LiveDaemonHealthState, probeDaemonHealth } from "@signet/core";
import { realpathSync } from "node:fs";
import { createServer } from "node:net";
import { normalizeWorkspacePath } from "./workspace.js";

export function resolveHostOrigin(portFlag: string | undefined, env: NodeJS.ProcessEnv, defaultPort: number): string {
	let raw = portFlag ?? env.SIGNET_PORT;
	if (raw === undefined) {
		const url = env.SIGNET_DAEMON_URL === undefined ? undefined : new URL(env.SIGNET_DAEMON_URL);
		if (url && url.protocol !== "http:" && url.protocol !== "https:")
			throw new Error("SIGNET_DAEMON_URL must use HTTP or HTTPS");
		raw =
			url && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
				? url.port || (url.protocol === "https:" ? "443" : "80")
				: String(defaultPort);
	}
	if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1 || Number(raw) > 65535)
		throw new Error("Host listen port must be an integer between 1 and 65535; choose --port <port>");
	return `http://127.0.0.1:${Number(raw)}`;
}

export async function assertHostPortAvailable(
	origin: string,
	bind = new URL(origin).hostname.replace(/^\[|\]$/g, ""),
): Promise<void> {
	const port = Number(new URL(origin).port || "80");
	await new Promise<void>((resolve, reject) => {
		const server = createServer();
		server.once("error", (error) =>
			reject(new Error(`Cannot listen on port ${port}; choose an unused --port <port>`, { cause: error })),
		);
		server.listen({ host: bind, port, exclusive: true }, () =>
			server.close((error) => (error ? reject(error) : resolve())),
		);
	});
}

export interface DaemonOwner {
	readonly agentsDir: string;
	readonly pid?: number;
}

function canonicalWorkspace(path: string): string {
	const normalized = normalizeWorkspacePath(path);
	return attempt(() => realpathSync(normalized)) ?? normalized;
}

export function sameWorkspace(left: string, right: string): boolean {
	return canonicalWorkspace(left) === canonicalWorkspace(right);
}

function isOwnedBy(state: LiveDaemonHealthState, owner: DaemonOwner): boolean {
	if (owner.pid !== undefined && state.pid !== owner.pid) return false;
	if (state.agentsDir === null) return state.kind !== "ready";
	return sameWorkspace(state.agentsDir, owner.agentsDir);
}

function databasePhase(state: LiveDaemonHealthState): LiveDaemonHealthState {
	if (state.kind !== "ready" || state.body.db !== false) return state;
	const owner = state.body.dbOwner;
	const failed = typeof owner === "object" && owner !== null && "state" in owner && owner.state === "failed";
	return { ...state, kind: failed ? "failed" : "starting" };
}

export async function probeOwnedDaemon(
	origins: readonly string[],
	owner: DaemonOwner,
): Promise<DaemonHealthState & { readonly origin?: string }> {
	const probes = await Promise.all(
		origins.map(async (origin) => {
			const state = await probeDaemonHealth(origin, { timeoutMs: 1200 });
			return state.kind === "down" ? [] : [{ origin, state: databasePhase(state) }];
		}),
	);
	const live = probes.flat();
	const owned = live.filter(({ state }) => isOwnedBy(state, owner));
	const best = owned.find(({ state }) => state.kind === "ready") ?? owned[0];
	if (best) return { ...best.state, origin: best.origin };
	const foreign = live[0];
	if (!foreign) return { kind: "down" };
	const serving = foreign.state.agentsDir === null ? "another process" : `workspace ${foreign.state.agentsDir}`;
	const expected = owner.pid === undefined ? "" : "the launched daemon PID and ";
	throw new Error(
		`${foreign.origin} answers for ${serving} (pid ${foreign.state.pid ?? "unknown"}), not ${expected}workspace ${owner.agentsDir}. Stop that process or choose a free port.`,
	);
}
