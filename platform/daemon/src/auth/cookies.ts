import { createHmac } from "node:crypto";
import { authCookieNames } from "@signet/core/auth-cookies";
import type { Context } from "hono";
import { setCookie } from "hono/cookie";
import { IdentityError, type OrganizationRow } from "./organization-store";

declare module "hono" {
	interface ContextVariableMap {
		authCookieSuffix: string | null;
	}
}

export function authCookieSuffix(secret: Buffer | null): string | null {
	return secret ? createHmac("sha256", secret).update("signet browser cookie names").digest("hex").slice(0, 16) : null;
}

export function authCookies(c: Context, org: { readonly public_url: string | null } | null = c.get("organization")) {
	const suffix = c.get("authCookieSuffix");
	if (!suffix) throw new IdentityError(503, "auth_unavailable", "Browser sessions need the daemon auth secret");
	const secure =
		c.get("requestNetwork")?.secure === true ||
		new URL(c.req.url).protocol === "https:" ||
		org?.public_url?.startsWith("https:") === true;
	return { secure, ...authCookieNames(suffix, secure) };
}

export function sessionCookies(
	c: Context,
	result: { accessToken?: string; csrf?: string | null; accessExpiresAt?: string },
	org: OrganizationRow | null,
) {
	if (!result.accessToken || !result.csrf) return;
	const maxAge = result.accessExpiresAt
		? Math.max(0, Math.floor((Date.parse(result.accessExpiresAt) - Date.now()) / 1000))
		: (org?.session_ttl_seconds ?? 604800);
	const names = authCookies(c, org);
	const secure = names.secure;
	setCookie(c, names.session, result.accessToken, {
		httpOnly: true,
		sameSite: "Lax",
		path: "/",
		secure,
		maxAge,
	});
	setCookie(c, names.csrf, result.csrf, {
		httpOnly: false,
		sameSite: "Lax",
		path: "/",
		secure,
		maxAge,
	});
}
