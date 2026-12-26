import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	attempt,
	attemptAsync,
	deleteLocalSecret,
	execWithSecrets,
	getSecretKeyring,
	listLocalSecretNames,
	normalizeSecretExecTimeoutMs,
	parseLocalSecretName,
	putLocalSecret,
	resolveWorkspaceLayout,
	type DaemonApiCall,
	type SecretKeyringResult,
} from "@signet/core";
import {
	acquireSingleInstanceLock,
	releaseSingleInstanceLock,
} from "../../../../platform/daemon/src/runtime/service/single-instance-lock";
import type { DaemonFetchResult } from "./daemon.js";
import { cliLocalWorkspace, cliTarget } from "./organization-target.js";

function errorResponse(error: string): { readonly ok: false; readonly data: { readonly error: string } } {
	return { ok: false, data: { error } };
}

function routeName(path: string): string | null {
	const prefix = "/api/secrets/";
	if (!path.startsWith(prefix)) return null;
	const encoded = path.slice(prefix.length);
	if (!encoded || encoded.includes("/")) return null;
	try {
		return parseLocalSecretName(decodeURIComponent(encoded));
	} catch {
		return null;
	}
}

function bodyRecord(body: unknown): Record<string, unknown> | null {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return null;
	return Object.fromEntries(Object.entries(body));
}

function stringRecord(value: unknown): Record<string, string> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const result: Record<string, string> = {};
	for (const [key, item] of Object.entries(value)) {
		if (typeof item !== "string") return null;
		result[key] = item;
	}
	return result;
}
export function createOfflineSecretApiCall(): DaemonApiCall {
	return async (method, path, body) => {
		if (method === "GET" && path === "/api/secrets") {
			return { ok: true, data: { secrets: listLocalSecretNames(), provider: "local" } };
		}

		if (method === "POST" && path === "/api/secrets/exec") {
			const request = bodyRecord(body);
			const command = request?.command;
			const secrets = stringRecord(request?.secrets);
			if (typeof command !== "string" || secrets === null) {
				return errorResponse("Command and secret references are required");
			}
			try {
				const result = await execWithSecrets(command, secrets, {
					timeoutMs: normalizeSecretExecTimeoutMs(request?.timeoutMs),
				});
				return { ok: true, data: { id: null, status: "completed", result } };
			} catch (error) {
				return errorResponse(error instanceof Error ? error.message : String(error));
			}
		}

		const name = routeName(path);
		if (name !== null && method === "POST") {
			const value = bodyRecord(body)?.value;
			if (typeof value !== "string" || value.length === 0) return errorResponse("Secret value cannot be empty");
			try {
				await putLocalSecret(name, value);
				return { ok: true, data: { success: true, name } };
			} catch (error) {
				return errorResponse(error instanceof Error ? error.message : String(error));
			}
		}

		if (name !== null && method === "DELETE") {
			try {
				const deleted = await deleteLocalSecret(name);
				return deleted ? { ok: true, data: { success: true, name } } : errorResponse(`Secret '${name}' not found`);
			} catch (error) {
				return errorResponse(error instanceof Error ? error.message : String(error));
			}
		}

		return errorResponse("This secret operation requires a running Signet daemon");
	};
}

export type WorkspaceClaim = { readonly owned: true } | { readonly owned: false; readonly release: () => void };

interface SecretCommandApiOptions {
	readonly daemonApiCall: DaemonApiCall;
	readonly offlineApiCall: DaemonApiCall;
	readonly daemonWorkspace: () => Promise<string | null>;
	readonly agentsDir: string;
	readonly claimWorkspace?: (create: boolean) => WorkspaceClaim;
	readonly readKeyring?: () => Promise<SecretKeyringResult>;
}

export function claimWorkspaceOwner(agentsDir: string, create: boolean): WorkspaceClaim {
	const path = join(resolveWorkspaceLayout(resolve(agentsDir)).runtime, "daemon.lock");
	if (!create && !existsSync(path)) return { owned: false, release: () => {} };
	const lock = acquireSingleInstanceLock(path, { writeMetadata: false, create });
	if (lock === null) return { owned: true };
	return { owned: false, release: () => releaseSingleInstanceLock(lock) };
}

export function createDaemonWorkspaceProbe(
	fetchDaemonResult: <T>(path: string, opts?: { timeout?: number }) => Promise<DaemonFetchResult<T>>,
): () => Promise<string | null> {
	return async () => {
		const health = await attemptAsync(() =>
			fetchDaemonResult<{ readonly agentsDir?: unknown }>("/health", { timeout: 2000 }),
		);
		if (!health?.ok || typeof health.data.agentsDir !== "string") return null;
		return health.data.agentsDir;
	};
}

function canonicalWorkspace(path: string): string {
	return attempt(() => realpathSync(resolve(path))) ?? resolve(path);
}

function isLocalSecretRead(method: string, path: string): boolean {
	return (method === "GET" && path === "/api/secrets") || (method === "POST" && path === "/api/secrets/exec");
}

function isUnavailableKeyring(result: SecretKeyringResult): boolean {
	return result.state === "unavailable" || result.state === "unsupported";
}

export function createSecretCommandApiCall(options: SecretCommandApiOptions): DaemonApiCall {
	const readKeyring = options.readKeyring ?? (() => getSecretKeyring(`workspace:${options.agentsDir}`).get());
	const claimWorkspace =
		options.claimWorkspace ?? ((create: boolean) => claimWorkspaceOwner(options.agentsDir, create));

	return async (method, path, body, timeoutMs) => {
		const target = selectedSecretTarget();
		if (target === "remote") return options.daemonApiCall(method, path, body, timeoutMs);

		if (target === "implicit") {
			const read = isLocalSecretRead(method, path);
			const claim = claimWorkspace(!read);
			if (!claim.owned) {
				if (read) {
					claim.release();
					return options.offlineApiCall(method, path, body, timeoutMs);
				}
				try {
					return await options.offlineApiCall(method, path, body, timeoutMs);
				} finally {
					claim.release();
				}
			}

			if (read) {
				let keyring: SecretKeyringResult | null = null;
				try {
					keyring = await readKeyring();
				} catch {}
				if (keyring !== null && isUnavailableKeyring(keyring)) {
					return options.offlineApiCall(method, path, body, timeoutMs);
				}
			}
		}

		const workspace = canonicalWorkspace(options.agentsDir);
		const reported = await options.daemonWorkspace();
		if (reported === null || canonicalWorkspace(reported) !== workspace) {
			return errorResponse(
				`Secret operations for workspace ${workspace} need the daemon that serves it, but the daemon this CLI reached ${
					reported === null ? "did not report a workspace" : `serves ${canonicalWorkspace(reported)}`
				}. Set SIGNET_DAEMON_URL to the daemon for ${workspace}${
					target === "implicit" ? ", or stop the running daemon to change secrets offline" : ""
				}.`,
			);
		}
		return options.daemonApiCall(method, path, body, timeoutMs);
	};
}

function selectedSecretTarget(): "implicit" | "explicit" | "remote" {
	const target = cliTarget();
	if (target === undefined || cliLocalWorkspace(target)) return "implicit";
	return target.remote ? "remote" : "explicit";
}
