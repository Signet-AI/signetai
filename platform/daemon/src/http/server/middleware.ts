import "./request-read";
import { isDbOwnerUnavailable, DbOwnerEpochRetiredError } from "../../db/owner/client";
import { getDbOwnerMaintenance } from "../../db/maintenance/maintenance";
import { ownerRequestProfiling } from "../../db/observability/request-profile";
import { isIP } from "node:net";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { readPendingResponse } from "../../db/integrity/read-pending";
import { cors } from "hono/cors";
import { isAuthOpenPath } from "../../auth";
import { organizationReadRequest } from "../../auth/agent-access";
import { createIdentityMiddleware, failure } from "../../auth/identity-middleware";
import { classifyCoreIsolationError } from "../../auth/write-destination";
import { recheckRelabelRead } from "../../recall/scope/relabel-gate";
import { bufferReadAudit } from "../../auth/organization-runtime";
import { logger } from "../../runtime/logging/logger";
import { hostRouteGuard } from "./host-route-guard";
import { organizationModeBlocked } from "../../auth/organization-mode-guard";
import { localTransportIdentity } from "./local-endpoint";
import { JsonBodyError, prepareJsonBody, streamedRequestBody } from "./request-body";
import { requestRoute } from "./request-route";
import { analyticsCollector, authConfig, authSecret, isAllowedOrigin, shuttingDown } from "../routes/state.js";

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isForeignBrowserWrite(c: Context): boolean {
	if (!UNSAFE_METHODS.has(c.req.method) || isAuthOpenPath(c.req.path)) return false;
	const origin = c.req.header("origin");
	if (["proxy", "public", "development"].includes(c.get("acceptedOrigin") ?? "")) return false;
	if (origin !== undefined && isAllowedOrigin(origin)) return false;
	if (c.req.header("sec-fetch-site") === "cross-site") return true;
	if (origin === undefined) return false;
	const url = new URL(c.req.url);
	if (origin !== url.origin) return true;
	const host = url.hostname.replace(/\.$/, "");
	return !LOOPBACK_HOSTNAMES.has(host) && isIP(host.replace(/^\[|\]$/g, "")) === 0;
}

export function registerGlobalMiddleware(app: Hono): void {
	app.onError((error, context) => {
		const pending = readPendingResponse(error, context);
		if (pending) return pending;
		if (isDbOwnerUnavailable(error)) {
			context.header("Retry-After", "1");
			return context.json(
				{ error: error.message, code: String(error.code), retryable: error.code !== "STALE_EPOCH" },
				503,
			);
		}
		if (error instanceof HTTPException) return error.getResponse();
		const denied = classifyCoreIsolationError(error);
		if (denied) return failure(context, denied);
		logger.error("daemon", "HTTP request failed", error);
		return context.text("Internal Server Error", 500);
	});
	app.use("*", ownerRequestProfiling(process.env.SIGNET_DB_PROFILE === "1"));
	app.use("*", recheckRelabelRead);
	app.use(
		"*",
		cors({
			origin: (origin) => (authConfig.mode !== "team" && isAllowedOrigin(origin) ? origin : null),
			credentials: true,
		}),
	);
	app.use("*", async (c, next) => {
		const ownerHealth = getDbOwnerMaintenance()?.health();
		if (
			!c.req.path.startsWith("/health") &&
			c.req.path !== "/api/status" &&
			ownerHealth?.state === "retired" &&
			ownerHealth.pid === null
		)
			throw new DbOwnerEpochRetiredError();
		if (shuttingDown && !c.req.path.startsWith("/health")) {
			c.status(503);
			return c.json({ error: "shutting down" });
		}
		if (
			organizationModeBlocked() &&
			!(c.req.method === "GET" && c.req.path.startsWith("/health")) &&
			!(localTransportIdentity() && c.req.path.startsWith("/api/org/convert"))
		)
			return c.json(
				{
					error: "This Signet is an organization and must run with auth.mode: team; restart after fixing agent.yaml",
					reason: "organization_requires_team_mode",
				},
				503,
			);
		return next();
	});
	const limitBody = bodyLimit({ maxSize: 10 * 1_048_576, onError: (c) => c.json({ error: "payload too large" }, 413) });
	const importBody = bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "payload too large" }, 413) });
	app.use("*", (c, next) =>
		streamedRequestBody(c) || c.req.path === "/api/hooks/stop"
			? next()
			: c.req.method === "POST" && c.req.path === "/api/sources/imports"
				? importBody(c, next)
				: limitBody(c, next),
	);
	let identityConfig = authConfig,
		identitySecret = authSecret,
		identity = createIdentityMiddleware(identityConfig, identitySecret);
	app.use("*", async (c, next) => {
		if (authConfig.mode !== "local" && !authSecret && !["/health", "/health/live"].includes(c.req.path)) {
			c.status(503);
			return c.json({ error: "server initializing" });
		}
		if (identityConfig !== authConfig || identitySecret !== authSecret) {
			identityConfig = authConfig;
			identitySecret = authSecret;
			identity = createIdentityMiddleware(identityConfig, identitySecret);
		}
		return identity(c, next);
	});
	app.use("*", hostRouteGuard);
	app.use("*", async (c, next) => {
		if (authConfig.mode !== "team" && !c.get("auth")?.claims && isForeignBrowserWrite(c)) {
			return c.json({ error: "cross-origin request rejected" }, 403);
		}
		try {
			await prepareJsonBody(c);
		} catch (error) {
			if (error instanceof JsonBodyError) return c.json({ error: error.message, reason: error.reason }, error.status);
			throw error;
		}
		return next();
	});
	app.use("*", async (c, next) => {
		const start = Date.now();
		await next();
		const duration = Date.now() - start;
		const principal = c.get("principal");
		if (
			c.get("organization") &&
			principal &&
			organizationReadRequest(c.req.method, c.req.path) &&
			c.req.path.startsWith("/api/")
		)
			bufferReadAudit(principal, requestRoute(c), c.get("readAuditAgent"), c.get("readAuditCount") ?? null);
		logger.api.request(c.req.method, requestRoute(c), c.res.status, duration);
		const actor = c.req.header("x-signet-actor");
		analyticsCollector.recordRequest(c.req.method, requestRoute(c), c.res.status, duration, actor ?? undefined);
		const p = c.req.path;
		if (p.includes("/remember") || p.includes("/save")) {
			analyticsCollector.recordLatency("remember", duration);
		} else if (p.includes("/recall") || p.includes("/search") || p.includes("/similar")) {
			analyticsCollector.recordLatency("recall", duration);
		} else if (p.includes("/modify") || p.includes("/forget") || p.includes("/recover")) {
			analyticsCollector.recordLatency("mutate", duration);
		}
	});
}
