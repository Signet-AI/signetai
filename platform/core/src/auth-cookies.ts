import { attempt } from "./attempt";

export const CSRF_COOKIE_HEADER = "x-signet-csrf-cookie";

export interface AuthCookieNames {
	readonly session: string;
	readonly csrf: string;
	readonly state: string;
}

export function authCookieNames(suffix: string, secure: boolean): AuthCookieNames {
	if (!/^[0-9a-f]{8,64}$/.test(suffix)) throw new TypeError("Auth cookie suffix must be lowercase hex");
	const prefix = secure ? "__Host-" : "";
	return {
		session: `${prefix}signet_session_${suffix}`,
		csrf: `${prefix}signet_csrf_${suffix}`,
		state: `${prefix}signet_oidc_state_${suffix}`,
	};
}

export function isCsrfCookieName(name: string): boolean {
	return /^(__Host-)?signet_csrf_[0-9a-f]{8,64}$/.test(name);
}

export function readCookie(cookieHeader: string, name: string): string | undefined {
	for (const entry of cookieHeader.split(";")) {
		const trimmed = entry.trim();
		const index = trimmed.indexOf("=");
		if (index > 0 && trimmed.slice(0, index) === name) {
			const raw = trimmed.slice(index + 1);
			return attempt(() => decodeURIComponent(raw)) ?? raw;
		}
	}
	return undefined;
}
