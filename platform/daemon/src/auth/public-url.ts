import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { updateSettings } from "./organization-admin";
import { requireAdmin, requireUser } from "./organization-operations";
import { IdentityError } from "./organization-store";
import type { Principal } from "./principal";

const NONCE_TTL_MS = 300_000;
const PENDING_LIMIT = 32;

interface PendingVerification {
	readonly origin: string;
	readonly userId: string;
	readonly expiresAt: number;
}

const pending = new Map<string, PendingVerification>();

function digest(nonce: string): string {
	return createHash("sha256").update(nonce).digest("base64url");
}

function prune(now: number): void {
	for (const [key, entry] of pending) if (entry.expiresAt <= now) pending.delete(key);
}

export function publicUrlOrigin(raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new IdentityError(400, "invalid_public_url", "Public URL must be an absolute HTTPS origin");
	}
	if (url.protocol !== "https:")
		throw new IdentityError(400, "public_url_not_https", "Public URL must use HTTPS; terminate TLS in front of Signet");
	if (url.username || url.password || url.search || url.hash || url.pathname !== "/")
		throw new IdentityError(
			400,
			"invalid_public_url",
			"Public URL must be an origin without path, query, or credentials",
		);
	return url.origin;
}

export function startPublicUrlVerification(p: Principal, raw: unknown) {
	requireAdmin(p);
	const user = requireUser(p);
	const input = z
		.object({ publicUrl: z.string().min(1).max(2048) })
		.strict()
		.parse(raw);
	const origin = publicUrlOrigin(input.publicUrl);
	const now = Date.now();
	prune(now);
	if (pending.size >= PENDING_LIMIT) throw new IdentityError(429, "busy", "Too many pending public URL verifications");
	const nonce = randomBytes(32).toString("base64url");
	const expiresAt = now + NONCE_TTL_MS;
	pending.set(digest(nonce), { origin, userId: user.userId, expiresAt });
	return { nonce, publicUrl: origin, expiresAt: new Date(expiresAt).toISOString() };
}

export async function confirmPublicUrl(
	p: Principal,
	raw: unknown,
	arrival: { readonly origin: string; readonly secure: boolean },
) {
	requireAdmin(p);
	const user = requireUser(p);
	const input = z
		.object({ nonce: z.string().min(16).max(256) })
		.strict()
		.parse(raw);
	const key = digest(input.nonce);
	const entry = pending.get(key);
	pending.delete(key);
	if (!entry || entry.expiresAt <= Date.now() || entry.userId !== user.userId)
		throw new IdentityError(409, "invalid_nonce", "Verification expired or was already used; start again");
	if (!arrival.secure)
		throw new IdentityError(400, "public_url_not_https", "Confirmation must arrive over HTTPS through the public URL");
	if (arrival.origin !== entry.origin)
		throw new IdentityError(409, "public_url_mismatch", `Confirmation arrived through ${arrival.origin}`);
	await updateSettings(p, { publicUrl: entry.origin });
	return { verified: true, publicUrl: entry.origin };
}

export async function clearPublicUrl(p: Principal) {
	requireAdmin(p);
	await updateSettings(p, { publicUrl: null });
	return { publicUrl: null };
}
