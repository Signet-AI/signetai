import type { Context } from "hono";
import { setCookie } from "hono/cookie";
import type { OrganizationRow } from "./organization-store";
export function authCookies(c: Context, org: { readonly public_url: string | null } | null = c.get("organization")) {
	const secure =
		c.get("requestNetwork")?.secure === true ||
		new URL(c.req.url).protocol === "https:" ||
		org?.public_url?.startsWith("https:") === true;
	const prefix = secure ? "__Host-" : "";
	return {
		secure,
		session: `${prefix}signet_session`,
		csrf: `${prefix}signet_csrf`,
		state: `${prefix}signet_oidc_state`,
	};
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
	const secure = new URL(c.req.url).protocol === "https:" || org?.public_url?.startsWith("https:") === true;
	setCookie(c, authCookies(c).session, result.accessToken, {
		httpOnly: true,
		sameSite: "Lax",
		path: "/",
		secure,
		maxAge,
	});
	setCookie(c, authCookies(c).csrf, result.csrf, {
		httpOnly: false,
		sameSite: "Lax",
		path: "/",
		secure,
		maxAge,
	});
}
