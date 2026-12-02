import { createHmac } from "node:crypto";
import { authCookieNames } from "@signet/core/auth-cookies";
import type { Context } from "hono";
import { IdentityError } from "./organization-store";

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
