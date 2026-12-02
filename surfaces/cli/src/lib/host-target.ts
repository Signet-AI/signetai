import { type DaemonHealthState, probeDaemonHealth } from "@signet/core";
import { createServer } from "node:net";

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

export async function probeHostDaemon(origin: string, pid: number, agentsDir: string): Promise<DaemonHealthState> {
	const state = await probeDaemonHealth(origin, { timeoutMs: 1200 });
	if (state.kind === "down") return state;
	if (state.pid !== pid || state.agentsDir !== agentsDir)
		throw new Error(
			`Port ${new URL(origin).port || "80"} readiness does not match the launched daemon PID and workspace; choose --port <port>`,
		);
	return state.kind === "ready" && state.body.db !== true ? { ...state, kind: "starting" } : state;
}

export async function isHostDaemonReady(origin: string, pid: number, agentsDir: string): Promise<boolean> {
	return (await probeHostDaemon(origin, pid, agentsDir)).kind === "ready";
}
