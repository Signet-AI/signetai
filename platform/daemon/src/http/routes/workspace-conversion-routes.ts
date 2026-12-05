import { randomBytes, timingSafeEqual } from "node:crypto";
import { userInfo } from "node:os";
import { attempt, suggestUsername } from "@signet/core";
import { CSRF_COOKIE_HEADER } from "@signet/core/auth-cookies";
import type { Context, Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { authCookieSuffix, authCookies, sessionCookies } from "../../auth/cookies";
import { failure } from "../../auth/identity-middleware";
import { isLoopbackRequest } from "../../auth/middleware";
import { IdentityError, readOrganization } from "../../auth/organization-store";
import { localEndpointStatus, localTransportIdentity } from "../server/local-endpoint";
import { jsonBody } from "../server/request-body";
import {
	acknowledgeConversion,
	commitWorkspaceConversion,
	controlTokenMatches,
	conversionStatusView,
	cutoverConversion,
	prepareConversion,
	retryLabeling,
	revertConversion,
} from "../../workspace/conversion";
import { type ConversionJob, readConversionJob, readLatestConversionJob } from "../../workspace/conversion-owner";

type Admission = "prepare" | "commit" | "control" | "read" | "retry";
type Caller = "socket" | "cli" | "browser";

function csrfCookie(c: Context): string {
	return `signet_convert_csrf_${new URL(c.req.url).port || "80"}`;
}
const CSRF_HEADER = "x-signet-convert-csrf";
const CSRF_TTL_MS = 30 * 60 * 1000;
const CSRF_LIMIT = 64;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const csrfTokens = new Map<string, number>();

function loopbackHost(host: string | undefined): boolean {
	if (!host) return false;
	const url = attempt(() => new URL(`http://${host}`));
	return url !== undefined && LOOPBACK_HOSTS.has(url.hostname);
}

export function browserConversionRequest(c: Context): "none" | "trusted" | "refused" {
	const origin = c.req.header("origin");
	const site = c.req.header("sec-fetch-site");
	if (origin === undefined && site === undefined) return "none";
	if (!isLoopbackRequest(c)) return "refused";
	const host = c.req.header("host");
	if (!loopbackHost(host)) return "refused";
	if (site !== undefined && site !== "same-origin") return "refused";
	if (origin === undefined) return c.req.method === "GET" ? "trusted" : "refused";
	const url = attempt(() => new URL(origin));
	if (!url || (url.protocol !== "http:" && url.protocol !== "https:") || url.host !== host) return "refused";
	return "trusted";
}

function issueCsrf(c: Context): string {
	const now = Date.now();
	for (const [token, expires] of csrfTokens) if (expires <= now) csrfTokens.delete(token);
	while (csrfTokens.size >= CSRF_LIMIT) {
		const oldest = csrfTokens.keys().next().value;
		if (oldest === undefined) break;
		csrfTokens.delete(oldest);
	}
	const token = randomBytes(32).toString("base64url");
	csrfTokens.set(token, now + CSRF_TTL_MS);
	setCookie(c, csrfCookie(c), token, {
		httpOnly: true,
		sameSite: "Strict",
		path: "/api/org/convert",
		maxAge: CSRF_TTL_MS / 1000,
	});
	return token;
}

function csrfValid(c: Context): boolean {
	const header = c.req.header(CSRF_HEADER);
	const cookie = getCookie(c, csrfCookie(c));
	if (!header || !cookie || header.length !== cookie.length) return false;
	if (!timingSafeEqual(Buffer.from(header), Buffer.from(cookie))) return false;
	const expires = csrfTokens.get(header);
	return expires !== undefined && expires > Date.now();
}

function claimantSession(c: Context, job: ConversionJob | null): boolean {
	const principal = c.get("principal");
	return Boolean(job?.progress.claimantId && principal?.userId === job.progress.claimantId);
}

async function admit(
	c: Context,
	admission: Admission,
	authMode: string,
	jobId?: string,
): Promise<{ caller: Caller; job: ConversionJob | null }> {
	const job = admission === "prepare" ? null : jobId ? await readConversionJob(jobId) : await readLatestConversionJob();
	if (localTransportIdentity()) return { caller: "socket", job };
	const browser = browserConversionRequest(c);
	if (browser === "refused")
		throw new IdentityError(
			403,
			"host_operation_local_only",
			"Conversion is only accepted from a browser on this machine at the dashboard's own address",
		);
	if (browser === "trusted") {
		if (c.req.method !== "GET" && authMode === "local" && !csrfValid(c))
			throw new IdentityError(403, "csrf_failed", "Reload Settings and try again");
		if (authMode !== "local" && admission === "read" && !job) return { caller: "browser", job };
		if (authMode !== "local" && admission !== "prepare" && admission !== "commit" && claimantSession(c, job))
			return { caller: "browser", job };
		if (authMode === "local") return { caller: "browser", job };
		throw new IdentityError(403, "host_operation_local_only", "Sign in as the administrator who converted this Signet");
	}
	const observing = admission === "read" || admission === "retry";
	if (observing && browser === "none" && authMode !== "local" && claimantSession(c, job)) return { caller: "cli", job };
	if (observing && browser === "none" && authMode === "local" && isLoopbackRequest(c)) return { caller: "cli", job };
	if (localEndpointStatus().status === "available")
		throw new IdentityError(
			403,
			"host_operation_local_only",
			"Run signet org convert on this machine; it uses the private socket",
		);
	if (!isLoopbackRequest(c))
		throw new IdentityError(403, "host_operation_local_only", "Conversion is only accepted from this machine");
	if (admission === "prepare" || admission === "commit" || (admission === "read" && !job))
		return { caller: "cli", job };
	if (!job || !controlTokenMatches(job, c.req.header("x-signet-conversion-token")))
		throw new IdentityError(403, "host_operation_local_only");
	return { caller: "cli", job };
}

function handler(fn: (c: Context) => Promise<Response>) {
	return async (c: Context) => {
		try {
			return await fn(c);
		} catch (error) {
			if (error instanceof IdentityError) return failure(c, error);
			if (error instanceof z.ZodError || error instanceof SyntaxError)
				return c.json({ error: "Invalid request body", reason: "invalid_request" }, 400);
			throw error;
		}
	};
}

export function registerWorkspaceConversionRoutes(
	app: Hono,
	agentsDir: string,
	authMode: () => "local" | "hybrid" | "team",
	authSecret: () => Buffer | null,
	port: number,
): void {
	app.get(
		"/api/org/convert/browser",
		handler(async (c) => {
			if (browserConversionRequest(c) !== "trusted" || authMode() !== "local")
				throw new IdentityError(403, "host_operation_local_only", "Open the dashboard on this machine to convert");
			c.header("Cache-Control", "no-store");
			const account = attempt(() => userInfo().username) ?? "";
			return c.json({ csrf: issueCsrf(c), suggestedUsername: suggestUsername(account), suggestedDisplayName: account });
		}),
	);
	app.get(
		"/api/org/convert",
		handler(async (c) => {
			const { job } = await admit(c, "read", authMode());
			if (!job) return c.json({ conversion: null });
			return c.json({ conversion: await conversionStatusView(job.id, authMode()) });
		}),
	);
	app.get(
		"/api/org/convert/:id",
		handler(async (c) => {
			const jobId = c.req.param("id") ?? "";
			await admit(c, "read", authMode(), jobId);
			const view = await conversionStatusView(jobId, authMode());
			if (!view) throw new IdentityError(404, "not_found");
			return c.json(view);
		}),
	);
	app.post(
		"/api/org/convert/prepare",
		handler(async (c) => {
			const { caller } = await admit(c, "prepare", authMode());
			const prepared = await prepareConversion(agentsDir, authMode(), await jsonBody(c)(), {
				browser: caller === "browser",
			});
			if (!("setupToken" in prepared) || caller !== "cli") return c.json(prepared);
			const { setupToken: _token, ...visible } = prepared;
			return c.json(visible);
		}),
	);
	app.post(
		"/api/org/convert/:id/commit",
		handler(async (c) => {
			const { caller } = await admit(c, "commit", authMode());
			c.header("Cache-Control", "no-store");
			const raw = await jsonBody(c)();
			const input =
				caller === "browser" && typeof raw === "object" && raw !== null ? { ...raw, client: "browser" } : raw;
			const result = await commitWorkspaceConversion(agentsDir, authMode(), c.req.param("id") ?? "", input);
			if (result.client !== "browser") return c.json(result);
			c.set("authCookieSuffix", authCookieSuffix(authSecret()));
			sessionCookies(c, result.session, await readOrganization());
			c.header(CSRF_COOKIE_HEADER, authCookies(c).csrf);
			const { session, ...visible } = result;
			return c.json({ ...visible, csrf: session.csrf, expiresAt: session.accessExpiresAt });
		}),
	);
	app.post(
		"/api/org/convert/:id/ack",
		handler(async (c) => {
			const jobId = c.req.param("id") ?? "";
			await admit(c, "control", authMode(), jobId);
			return c.json(await acknowledgeConversion(jobId, await jsonBody(c)()));
		}),
	);
	app.post(
		"/api/org/convert/:id/cutover",
		handler(async (c) => {
			const jobId = c.req.param("id") ?? "";
			await admit(c, "control", authMode(), jobId);
			return c.json(await cutoverConversion(agentsDir, jobId));
		}),
	);
	app.post(
		"/api/org/convert/:id/labeling/retry",
		handler(async (c) => {
			const jobId = c.req.param("id") ?? "";
			await admit(c, "retry", authMode(), jobId);
			return c.json(await retryLabeling(jobId, authMode()));
		}),
	);
	app.post(
		"/api/org/convert/:id/revert",
		handler(async (c) => {
			const jobId = c.req.param("id") ?? "";
			await admit(c, "control", authMode(), jobId);
			return c.json(await revertConversion(agentsDir, jobId, { workspace: agentsDir, port }));
		}),
	);
}
