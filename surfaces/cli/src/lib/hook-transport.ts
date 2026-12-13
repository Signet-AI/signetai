import { hookLifecycleMappings } from "./hook-lifecycle.js";
import { connectorRegistryKey } from "./connector-registry.js";
import { SignetApiError, SignetError, SignetTimeoutError } from "../../../../libs/sdk/src/index.js";
import { ConnectorRegistry, NodeTransport, resolveTarget } from "../../../../libs/sdk/src/node.js";
import type { DaemonFetchResult } from "./daemon.js";

export type HookFetch = (<T>(
	path: string,
	options?: RequestInit & { timeout?: number; nativeHookEvent?: string },
) => Promise<DaemonFetchResult<T>>) & { readonly remote: boolean };
export async function createHookFetch(harness: string): Promise<HookFetch> {
	const registryKey = connectorRegistryKey(harness);
	const target = await resolveTarget({ harness: registryKey });
	const entry = (await new ConnectorRegistry().read())[registryKey];
	const transport = new NodeTransport(target, {
		headers: { "x-signet-runtime-path": "legacy" },
		deliveryPaths: ["/api/hooks/stop"],
		onTranscriptFailure: () => undefined,
		hookLifecycle: Object.hasOwn(hookLifecycleMappings, harness) ? hookLifecycleMappings[harness] : undefined,
	});
	const fetch = async <T>(
		path: string,
		options?: RequestInit & { timeout?: number; nativeHookEvent?: string },
	): Promise<DaemonFetchResult<T>> => {
		try {
			let body: unknown = typeof options?.body === "string" ? JSON.parse(options.body) : undefined;
			if (entry?.agentId && typeof body === "object" && body !== null && !Array.isArray(body) && !("agentId" in body))
				body = { ...body, agentId: entry.agentId };
			const headers = new Headers(options?.headers);
			headers.delete("content-type");
			const data = await transport.request<T>(options?.method ?? "GET", path, {
				body,
				headers: Object.fromEntries(headers),
				timeoutMs: options?.timeout,
				nativeHookEvent: options?.nativeHookEvent,
				signal: options?.signal ?? undefined,
			});
			return { ok: true, data };
		} catch (error) {
			if (error instanceof SignetApiError)
				return { ok: false, reason: "http", status: error.status, body: error.body, error: error.message };
			return {
				ok: false,
				reason: error instanceof SignetTimeoutError ? "timeout" : "offline",
				body: { reason: error instanceof SignetError ? error.code : "request_failed" },
				error: error instanceof Error ? error.message : "Hook delivery failed",
			};
		}
	};
	return Object.assign(fetch, { remote: target.remote });
}
