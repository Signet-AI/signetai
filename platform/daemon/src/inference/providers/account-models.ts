import { getClientVersion, normalizeContext } from "@earendil-works/pi-ai";
import { streamSimple as codexStreamSimple } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { attempt } from "@signet/core";
import { resolveOAuthCredential } from "./oauth";

const CODEX_PROVIDER = "openai-codex";
const CODEX_MODELS_URL = "https://chatgpt.com/backend-api/codex/models";
const JWT_AUTH_CLAIM = "https://api.openai.com/auth";
const FETCH_TIMEOUT_MS = 5_000;
const LISTED_TTL_MS = 15 * 60_000;
const UNVERIFIED_TTL_MS = 60_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_ACCOUNTS = 16;
const REQUEST_SHAPE_HEADERS = [
	"accept",
	"content-type",
	"content-encoding",
	"openai-beta",
	"session-id",
	"x-client-request-id",
];

export type AccountModelList =
	| { readonly state: "listed"; readonly models: readonly string[] }
	| { readonly state: "unverified"; readonly reason: string };

export type AccountModelAccess =
	| { readonly state: "listed"; readonly model: string }
	| { readonly state: "not_listed" | "unverified"; readonly model: string; readonly reason: string };

const cache = new Map<string, { readonly list: AccountModelList; readonly expiresAt: number }>();
const flights = new Map<string, Promise<AccountModelList>>();
let generation = 0;

class CapturedCodexRequest extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function chatgptAccountId(token: string): string | undefined {
	const payload = token.split(".")[1];
	if (!payload) return undefined;
	const claims: unknown = attempt(() => JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
	if (!isRecord(claims)) return undefined;
	const auth = claims[JWT_AUTH_CLAIM];
	if (!isRecord(auth)) return undefined;
	const id = auth.chatgpt_account_id;
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

function unverified(reason: string): AccountModelList {
	return { state: "unverified", reason };
}

export async function codexInferenceHeaders(token: string): Promise<Headers> {
	const model = getBuiltinModels(CODEX_PROVIDER)[0];
	if (!model) throw new Error("pi-ai has no openai-codex model to derive request headers from");
	let captured: Headers | undefined;
	const capture: typeof fetch = Object.assign(
		async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			captured = new Headers(init?.headers);
			throw new CapturedCodexRequest();
		},
		{ preconnect: fetch.preconnect },
	);
	await codexStreamSimple(
		model,
		normalizeContext({ messages: [{ role: "user", content: "", timestamp: Date.now() }] }),
		{ apiKey: token, transport: "sse", maxRetries: 0, fetch: capture },
	).result();
	if (!captured) throw new Error("pi-ai did not build an openai-codex request for this sign-in");
	for (const name of REQUEST_SHAPE_HEADERS) captured.delete(name);
	captured.set("accept", "application/json");
	return captured;
}

export function codexModelsUrl(): string {
	return `${CODEX_MODELS_URL}?client_version=${encodeURIComponent(getClientVersion())}`;
}

async function readBoundedJson(response: Response): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) return undefined;
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		total += next.value.byteLength;
		if (total > MAX_RESPONSE_BYTES) {
			await reader.cancel();
			throw new Error(`model list exceeded ${MAX_RESPONSE_BYTES} bytes`);
		}
		chunks.push(next.value);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function modelSlugs(body: unknown): readonly string[] | undefined {
	if (!isRecord(body) || !Array.isArray(body.models)) return undefined;
	const slugs = body.models.flatMap((model) => (isRecord(model) && typeof model.slug === "string" ? [model.slug] : []));
	return slugs.length > 0 ? slugs : undefined;
}

async function fetchCodexModels(token: string): Promise<AccountModelList> {
	try {
		const response = await fetch(codexModelsUrl(), {
			headers: await codexInferenceHeaders(token),
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return unverified(`ChatGPT model list request failed with HTTP ${response.status}`);
		}
		const slugs = modelSlugs(await readBoundedJson(response));
		if (!slugs) return unverified("ChatGPT model list response had no models");
		return { state: "listed", models: slugs };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return unverified(`ChatGPT model list request failed: ${message.slice(0, 200)}`);
	}
}

function remember(accountId: string, list: AccountModelList): AccountModelList {
	cache.delete(accountId);
	if (cache.size >= MAX_CACHED_ACCOUNTS) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	const ttl = list.state === "listed" ? LISTED_TTL_MS : UNVERIFIED_TTL_MS;
	cache.set(accountId, { list, expiresAt: Date.now() + ttl });
	return list;
}

function startRefresh(token: string, accountId: string): Promise<AccountModelList> {
	const existing = flights.get(accountId);
	if (existing) return existing;
	const started = generation;
	const flight = fetchCodexModels(token)
		.then((list) => (started === generation ? remember(accountId, list) : list))
		.finally(() => {
			if (flights.get(accountId) === flight) flights.delete(accountId);
		});
	flights.set(accountId, flight);
	return flight;
}

export function accountModelListApplies(providerFamily: string): boolean {
	return providerFamily === CODEX_PROVIDER;
}

export function refreshCodexAccountModels(token: string): Promise<AccountModelList> {
	const accountId = chatgptAccountId(token);
	if (!accountId) return Promise.resolve(unverified("ChatGPT sign-in token has no account id"));
	const cached = cache.get(accountId);
	if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.list);
	return startRefresh(token, accountId);
}

export function peekCodexAccountModels(token: string): AccountModelList {
	const accountId = chatgptAccountId(token);
	if (!accountId) return unverified("ChatGPT sign-in token has no account id");
	const cached = cache.get(accountId);
	if (!cached || cached.expiresAt <= Date.now()) void startRefresh(token, accountId);
	return cached?.list ?? unverified("ChatGPT model list is still loading");
}

export function accountModelAccess(list: AccountModelList, model: string): AccountModelAccess {
	if (list.state === "unverified") return { state: "unverified", model, reason: list.reason };
	if (list.models.includes(model)) return { state: "listed", model };
	return {
		state: "not_listed",
		model,
		reason: `model ${model} is not listed for the signed-in ChatGPT account (listed: ${list.models.join(", ")})`,
	};
}

export async function connectedAccountModels(providerFamily: string): Promise<AccountModelList | undefined> {
	if (!accountModelListApplies(providerFamily)) return undefined;
	let credential: Awaited<ReturnType<typeof resolveOAuthCredential>>;
	try {
		credential = await resolveOAuthCredential(providerFamily);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return unverified(`ChatGPT sign-in could not be read: ${message.slice(0, 200)}`);
	}
	if (!credential) return undefined;
	return refreshCodexAccountModels(credential.apiKey);
}

export function warmConnectedAccountModels(providerFamily: string): void {
	void connectedAccountModels(providerFamily);
}

export function resetAccountModelCache(): void {
	generation += 1;
	cache.clear();
	flights.clear();
}
