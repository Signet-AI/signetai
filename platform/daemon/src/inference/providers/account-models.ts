import { attempt } from "@signet/core";
import { resolveOAuthCredential } from "./oauth";

const CODEX_PROVIDER = "openai-codex";
const CODEX_MODELS_URL = "https://chatgpt.com/backend-api/codex/models";
const CODEX_CLIENT_VERSION = "0.159.3";
const JWT_AUTH_CLAIM = "https://api.openai.com/auth";
const FETCH_TIMEOUT_MS = 5_000;
const VERIFIED_TTL_MS = 15 * 60_000;
const UNVERIFIED_TTL_MS = 60_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_CACHED_ACCOUNTS = 16;

export type AccountModelList =
	| { readonly state: "verified"; readonly models: readonly string[] }
	| { readonly state: "unverified"; readonly reason: string };

export type AccountModelAccess =
	| { readonly state: "verified"; readonly model: string }
	| { readonly state: "unsupported" | "unverified"; readonly model: string; readonly reason: string };

const cache = new Map<string, { readonly list: AccountModelList; readonly expiresAt: number }>();
const flights = new Map<string, Promise<AccountModelList>>();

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

async function fetchCodexModels(token: string, accountId: string): Promise<AccountModelList> {
	const url = `${CODEX_MODELS_URL}?client_version=${CODEX_CLIENT_VERSION}`;
	try {
		const response = await fetch(url, {
			headers: { Authorization: `Bearer ${token}`, "chatgpt-account-id": accountId, accept: "application/json" },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!response.ok) {
			await response.body?.cancel();
			return unverified(`ChatGPT model list request failed with HTTP ${response.status}`);
		}
		const slugs = modelSlugs(await readBoundedJson(response));
		if (!slugs) return unverified("ChatGPT model list response had no models");
		return { state: "verified", models: slugs };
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
	const ttl = list.state === "verified" ? VERIFIED_TTL_MS : UNVERIFIED_TTL_MS;
	cache.set(accountId, { list, expiresAt: Date.now() + ttl });
	return list;
}

export function accountModelListApplies(providerFamily: string): boolean {
	return providerFamily === CODEX_PROVIDER;
}

export async function codexAccountModels(token: string): Promise<AccountModelList> {
	const accountId = chatgptAccountId(token);
	if (!accountId) return unverified("ChatGPT sign-in token has no account id");
	const cached = cache.get(accountId);
	if (cached && cached.expiresAt > Date.now()) return cached.list;
	const existing = flights.get(accountId);
	if (existing) return existing;
	const flight = fetchCodexModels(token, accountId)
		.then((list) => remember(accountId, list))
		.finally(() => flights.delete(accountId));
	flights.set(accountId, flight);
	return flight;
}

export async function checkAccountModel(
	providerFamily: string,
	token: string,
	model: string,
): Promise<AccountModelAccess | undefined> {
	if (!accountModelListApplies(providerFamily)) return undefined;
	const list = await codexAccountModels(token);
	if (list.state === "unverified") return { state: "unverified", model, reason: list.reason };
	if (list.models.includes(model)) return { state: "verified", model };
	return {
		state: "unsupported",
		model,
		reason: `model ${model} is not offered to the signed-in ChatGPT account (offered: ${list.models.join(", ")})`,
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
	return codexAccountModels(credential.apiKey);
}

export function resetAccountModelCache(): void {
	cache.clear();
}
