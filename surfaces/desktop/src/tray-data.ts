import { attemptAsync } from "@signet/core/attempt";

export type TrayAccess =
	| { readonly kind: "open" }
	| { readonly kind: "signed-in"; readonly token: string }
	| { readonly kind: "signed-out" };

export interface TrayReadings {
	readonly access: TrayAccess;
	readonly memories: Readonly<Record<string, unknown>> | null;
	readonly diagnostics: Readonly<Record<string, unknown>> | null;
	readonly embeddings: Readonly<Record<string, unknown>> | null;
}

export function record(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value))
		: null;
}

async function read(url: string, timeoutMs: number, token: string | null): Promise<unknown> {
	const response = await attemptAsync(() =>
		fetch(url, {
			signal: AbortSignal.timeout(timeoutMs),
			headers: token ? { authorization: `Bearer ${token}` } : {},
		}),
	);
	if (!response?.ok) return null;
	return (await attemptAsync(() => response.json())) ?? null;
}

export async function trayAccess(
	baseUrl: string,
	credential: () => Promise<string | null>,
	timeoutMs = 5000,
): Promise<TrayAccess> {
	const methods = record(await read(`${baseUrl}/api/auth/methods`, timeoutMs, null));
	if (methods?.mode !== "team") return { kind: "open" };
	const token = await attemptAsync(credential);
	return token ? { kind: "signed-in", token } : { kind: "signed-out" };
}

export async function readTray(
	baseUrl: string,
	credential: () => Promise<string | null>,
	timeoutMs = 5000,
): Promise<TrayReadings> {
	const access = await trayAccess(baseUrl, credential, timeoutMs);
	if (access.kind === "signed-out") return { access, memories: null, diagnostics: null, embeddings: null };
	const token = access.kind === "signed-in" ? access.token : null;
	const [memories, diagnostics, embeddings] = await Promise.all([
		read(`${baseUrl}/api/memories?limit=10&agentId=all`, timeoutMs, token),
		read(`${baseUrl}/api/diagnostics`, timeoutMs, token),
		read(`${baseUrl}/api/embeddings/status`, timeoutMs, token),
	]);
	return {
		access,
		memories: record(memories),
		diagnostics: record(diagnostics),
		embeddings: record(embeddings),
	};
}
