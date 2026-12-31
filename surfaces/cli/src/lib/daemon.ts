import { existsSync, readFileSync } from "node:fs";
import { atomicPrivateWrite, configDirectory, withFileLock } from "@signet/core/private-state";
import { formatYaml } from "@signet/core";
import { join } from "node:path";
import { parseSimpleYaml, resolveSignetDaemonUrl } from "@signet/core";
import { selectedFetch } from "./socket-transport.js";
import type { CliSelection } from "./organization-target.js";
import {
	SignetError,
	apiError,
	SignetNetworkError,
	SignetResponseError,
	SignetTimeoutError,
} from "../../../../libs/sdk/src/errors.js";

export type DaemonFetch = <T>(path: string, opts?: RequestInit & { timeout?: number }) => Promise<T | null>;

export type DaemonFetchFailure = "offline" | "timeout" | "http" | "invalid-json";

export type DaemonFetchResult<T> =
	| { readonly ok: true; readonly data: T }
	| {
			readonly ok: false;
			readonly reason: DaemonFetchFailure;
			readonly status?: number;
			readonly error?: string;
			readonly body?: unknown;
			readonly refused?: boolean;
	  };

export type DaemonStreamResult =
	| { readonly ok: true; readonly response: Response }
	| {
			readonly ok: false;
			readonly reason: DaemonFetchFailure;
			readonly status?: number;
			readonly error?: string;
			readonly body?: unknown;
	  };

export type DaemonApiCall = (
	method: string,
	path: string,
	body?: unknown,
	timeoutMs?: number,
) => Promise<{ readonly ok: boolean; readonly data: unknown; readonly unreachable?: boolean }>;

function errorName(err: unknown): string {
	if (typeof err !== "object" || err === null) return "";
	const name = Reflect.get(err, "name");
	return typeof name === "string" ? name : "";
}

function isTimeoutError(err: unknown): boolean {
	const name = errorName(err);
	if (name === "AbortError" || name === "TimeoutError") return true;
	const code = typeof err === "object" && err !== null ? Reflect.get(err, "code") : undefined;
	return code === "ABORT_ERR";
}
function isConnectionRefused(err: unknown): boolean {
	const code = typeof err === "object" && err !== null ? Reflect.get(err, "code") : undefined;
	return code === "ConnectionRefused" || code === "ECONNREFUSED";
}
async function readHttpErrorBody(res: Response): Promise<{ readonly error?: string; readonly body?: unknown }> {
	const text = await res.text().catch(() => "");
	if (!text.trim()) return {};
	try {
		const parsed = JSON.parse(text) as { error?: unknown };
		const error = typeof parsed?.error === "string" && parsed.error.trim() ? parsed.error : undefined;
		return { ...(error ? { error } : {}), body: parsed };
	} catch {
		return {};
	}
}

function createStreamAbortSignal(
	callerSignal: AbortSignal | undefined,
	timeoutMs: number | undefined,
): { readonly signal: AbortSignal | undefined; readonly cleanup: () => void } {
	if (!callerSignal && !(timeoutMs && timeoutMs > 0)) return { signal: undefined, cleanup: () => {} };
	if (!timeoutMs || timeoutMs <= 0) return { signal: callerSignal, cleanup: () => {} };

	const controller = new AbortController();
	const abortFromCaller = () => controller.abort(callerSignal?.reason);
	if (callerSignal?.aborted) abortFromCaller();
	else callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
	const timeout = setTimeout(() => controller.abort(new DOMException("Request timed out", "TimeoutError")), timeoutMs);
	return {
		signal: controller.signal,
		cleanup: () => {
			clearTimeout(timeout);
			callerSignal?.removeEventListener("abort", abortFromCaller);
		},
	};
}

interface JsonTarget {
	readonly url: string;
	readonly fetchDaemonResult: <T>(
		path: string,
		opts?: RequestInit & { timeout?: number },
	) => Promise<DaemonFetchResult<T>>;
}

export function daemonRequestFailure(
	result: Extract<DaemonFetchResult<unknown>, { readonly ok: false }>,
	url: string,
): SignetError {
	if (result.reason === "http" && result.status !== undefined) {
		const body = typeof result.body === "object" && result.body !== null ? result.body : {};
		const message: unknown = result.error ?? Reflect.get(body, "message");
		return apiError(result.status, {
			...body,
			error: typeof message === "string" ? message : `The daemon at ${url} answered HTTP ${result.status}`,
		});
	}
	if (result.reason === "timeout")
		return new SignetError(`The daemon at ${url} did not answer in time`, "request_timeout");
	if (result.reason === "invalid-json")
		return new SignetError(`The daemon at ${url} returned an invalid response`, "invalid_response");
	return result.refused
		? new SignetError(
				`Daemon is not running, or cannot be reached at ${url}. To start the daemon of this machine: signet daemon start`,
				"daemon_unavailable",
			)
		: new SignetError(`The daemon at ${url} closed the connection without answering`, "network_error");
}

export function daemonError(error: unknown, url: string): unknown {
	if (error instanceof SignetResponseError) return daemonRequestFailure({ ok: false, reason: "invalid-json" }, url);
	if (error instanceof SignetTimeoutError) return daemonRequestFailure({ ok: false, reason: "timeout" }, url);
	if (error instanceof SignetNetworkError && isConnectionRefused(error.cause))
		return daemonRequestFailure({ ok: false, reason: "offline", refused: true }, url);
	return error;
}

export async function requestJson(
	target: JsonTarget,
	method: string,
	path: string,
	body?: unknown,
	timeoutMs?: number,
): Promise<object> {
	const result = await target
		.fetchDaemonResult<unknown>(path, {
			method,
			timeout: timeoutMs,
			...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
		})
		.catch((error: unknown) => {
			throw daemonError(error, target.url);
		});
	if (!result.ok) throw daemonRequestFailure(result, target.url);
	if (typeof result.data !== "object" || result.data === null)
		throw daemonRequestFailure({ ok: false, reason: "invalid-json" }, target.url);
	return result.data;
}

export type DaemonClient = ReturnType<typeof createDaemonClient>;

export function createDaemonClient(selection: CliSelection): {
	readonly url: string;
	readonly transport: "socket" | "tcp";
	readonly localWorkspace: boolean;
	readonly hasCredential: boolean;
	readonly fetchFromDaemon: DaemonFetch;
	readonly fetchDaemonResult: <T>(
		path: string,
		opts?: RequestInit & { timeout?: number; socketOnly?: boolean },
	) => Promise<DaemonFetchResult<T>>;
	readonly fetchDaemonStream: (path: string, opts?: RequestInit & { timeout?: number }) => Promise<DaemonStreamResult>;
	readonly secretApiCall: DaemonApiCall;
	readonly apiCall: DaemonApiCall;
} {
	const { target, transport: remote, agent } = selection;
	const { url } = target;
	let usedTransport: "socket" | "tcp" = "tcp";
	const localFetch = async (path: string, options: RequestInit, socketOnly = false): Promise<Response> => {
		const socket = await selection.socket();
		usedTransport = socket ? "socket" : "tcp";
		if (!socket && socketOnly)
			throw new SignetError("This request is sent only over the private local socket", "local_socket_unavailable");
		const headers = new Headers(options.headers);
		if (agent) headers.set("x-signet-agent-id", agent);
		try {
			return await selectedFetch(selection, `${url}${path}`, { ...options, headers });
		} catch (error) {
			if (!socket || isConnectionRefused(error) || options.signal?.aborted) throw error;
			throw new SignetError(
				error instanceof Error ? error.message : "Local socket unavailable",
				"local_socket_unavailable",
			);
		}
	};

	const fetchDaemonResult = async <T>(
		path: string,
		opts?: RequestInit & { timeout?: number; socketOnly?: boolean },
	): Promise<DaemonFetchResult<T>> => {
		const { timeout, socketOnly, ...fetchOpts } = opts || {};
		if (remote) {
			if (socketOnly)
				throw new SignetError("This request is sent only over the private local socket", "local_socket_unavailable");
			if (fetchOpts.body !== undefined && typeof fetchOpts.body !== "string")
				throw new Error("This organization operation requires a JSON request body");
			return {
				ok: true,
				data: await remote.request<T>(fetchOpts.method ?? "GET", path, {
					body: typeof fetchOpts.body === "string" ? JSON.parse(fetchOpts.body) : undefined,
					headers: {
						...Object.fromEntries(new Headers(fetchOpts.headers)),
						...(agent ? { "x-signet-agent-id": agent } : {}),
					},
					signal: fetchOpts.signal ?? undefined,
					timeoutMs: timeout ?? 5000,
				}),
			};
		}
		try {
			const signal = AbortSignal.timeout(timeout || 5_000);
			const res = await localFetch(path, { ...fetchOpts, signal }, socketOnly);
			if (!res.ok) {
				const response = await readHttpErrorBody(res);
				return { ok: false, reason: "http", status: res.status, ...response };
			}
			try {
				const data: T = await res.json();
				return { ok: true, data };
			} catch {
				return { ok: false, reason: signal.aborted ? "timeout" : "invalid-json", status: res.status };
			}
		} catch (err) {
			if (err instanceof SignetError) throw err;
			if (isTimeoutError(err)) {
				return { ok: false, reason: "timeout" };
			}
			return { ok: false, reason: "offline", refused: isConnectionRefused(err) };
		}
	};

	const fetchDaemonStream = async (
		path: string,
		opts?: RequestInit & { timeout?: number },
	): Promise<DaemonStreamResult> => {
		const { timeout, ...fetchOpts } = opts || {};
		if (remote) {
			const timeoutMs = timeout ?? 5000;
			const signal = fetchOpts.signal
				? AbortSignal.any([fetchOpts.signal, AbortSignal.timeout(timeoutMs)])
				: AbortSignal.timeout(timeoutMs);
			const headers = new Headers(fetchOpts.headers);
			const token = await target.credential.get({ signal, timeoutMs });
			if (token) headers.set("authorization", `Bearer ${token}`);
			if (agent) headers.set("x-signet-agent-id", agent);
			let response: Response;
			try {
				response = await fetch(`${url}${path}`, { ...fetchOpts, headers, signal, redirect: "manual" });
			} catch (error) {
				if (signal.aborted) throw new SignetTimeoutError(timeoutMs);
				throw new SignetNetworkError(
					"Could not reach the organization instance",
					error instanceof Error ? error : new Error(String(error)),
				);
			}
			if (!response.ok) {
				const error = await readHttpErrorBody(response);
				throw apiError(response.status, error.body ?? { error: error.error ?? "Request failed" });
			}
			return { ok: true, response };
		}
		const streamSignal = createStreamAbortSignal(fetchOpts.signal ?? undefined, timeout ?? 5_000);
		try {
			const res = await localFetch(path, { ...fetchOpts, signal: streamSignal.signal });
			if (!res.ok) {
				const response = await readHttpErrorBody(res);
				return { ok: false, reason: "http", status: res.status, ...response };
			}
			if (!res.body) return { ok: false, reason: "invalid-json", status: res.status };
			return { ok: true, response: res };
		} catch (err) {
			if (err instanceof SignetError) throw err;
			if (isTimeoutError(err)) return { ok: false, reason: "timeout" };
			return { ok: false, reason: "offline" };
		} finally {
			streamSignal.cleanup();
		}
	};

	const fetchFromDaemon: DaemonFetch = async <T>(
		path: string,
		opts?: RequestInit & { timeout?: number },
	): Promise<T | null> => {
		const res = await fetchDaemonResult<T>(path, opts);
		if (!res.ok) {
			if (res.reason === "http" && (res.status === 401 || res.status === 403)) throw apiError(res.status, res.body);
			return null;
		}
		return res.data;
	};

	const secretApiCall: DaemonApiCall = async (
		method: string,
		path: string,
		body?: unknown,
		timeoutMs = 5_000,
	): ReturnType<DaemonApiCall> => {
		if (remote) return { ok: true, data: await remote.request(method, path, { body, timeoutMs }) };
		try {
			const res = await localFetch(path, {
				method,
				headers: body ? { "Content-Type": "application/json" } : undefined,
				body: body ? JSON.stringify(body) : undefined,
				signal: AbortSignal.timeout(timeoutMs),
			});
			const text = await res.text();
			let data: unknown;
			try {
				data = JSON.parse(text);
			} catch {
				data = { error: text || "Request failed" };
			}
			return { ok: res.ok, data };
		} catch (err) {
			if (err instanceof SignetError) throw err;
			if (isTimeoutError(err)) {
				return {
					ok: false,
					data: { error: `Request timed out after ${timeoutMs}ms` },
				};
			}
			return {
				ok: false,
				data: { error: "Could not reach Signet daemon" },
				unreachable: true,
			};
		}
	};

	const apiCall: DaemonApiCall = async (method, path, body, timeoutMs) => ({
		ok: true,
		data: await requestJson({ url, fetchDaemonResult }, method, path, body, timeoutMs),
	});

	return {
		apiCall,
		get transport() {
			return usedTransport;
		},
		url,
		localWorkspace: selection.local,
		hasCredential: target.credential.source !== "none",
		fetchFromDaemon,
		fetchDaemonResult,
		fetchDaemonStream,
		secretApiCall,
	};
}
function clientConfigFile() {
	return join(configDirectory(), "config.yaml");
}
function daemonConfiguration(file: string): Record<string, unknown> {
	const value: unknown = existsSync(file) ? parseSimpleYaml(readFileSync(file, "utf8")) : {};
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error("Invalid client daemon configuration");
	return Object.fromEntries(Object.entries(value));
}
export async function saveDaemonLoginUrl(url: string): Promise<void> {
	const normalized = resolveSignetDaemonUrl({ env: {}, configUrl: url });
	const file = clientConfigFile();
	await withFileLock(`${file}.lock`, async () => {
		const value = daemonConfiguration(file);
		const daemon = value.daemon ?? {};
		if (typeof daemon !== "object" || daemon === null || Array.isArray(daemon))
			throw new Error("Invalid client daemon configuration");
		await atomicPrivateWrite(file, formatYaml({ ...value, daemon: { ...daemon, url: normalized } }));
	});
}
export function readDaemonUrlConfig(agentsDir: string): string | undefined {
	try {
		const file = existsSync(clientConfigFile()) ? clientConfigFile() : join(agentsDir, "agent.yaml");
		const value = daemonConfiguration(file);
		const daemon = value.daemon;
		if (daemon === undefined) return undefined;
		if (typeof daemon !== "object" || daemon === null || Array.isArray(daemon))
			throw new Error("Invalid client daemon configuration");
		const url = "url" in daemon ? daemon.url : undefined;
		if (url === undefined) return undefined;
		if (typeof url !== "string" || !url.trim()) throw new Error("Invalid client daemon URL");
		return resolveSignetDaemonUrl({ env: {}, configUrl: url });
	} catch (error) {
		throw new SignetError(error instanceof Error ? error.message : String(error), "invalid_config");
	}
}

export function daemonNotRunning(): SignetError {
	return new SignetError("Daemon is not running. Start it with: signet daemon start", "daemon_unavailable");
}
