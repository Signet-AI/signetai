import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AuthConfig } from "../../auth/config";
import { failure } from "../../auth/identity-middleware";
import { IdentityError } from "../../auth/organization-store";
import { computeRequestNetwork } from "../../auth/request-network";
import { localTransportIdentity } from "../server/local-endpoint";
import {
	acceptProbe,
	disableRemoteAccess,
	enableRemoteAccess,
	type RemoteAccessContext,
	remoteAccessStatus,
	requireOrganizationMode,
} from "../server/remote-access";
import { jsonBody } from "../server/request-body";
import { browserConversionRequest } from "./workspace-conversion-routes";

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

export function hostOperator(c: Context) {
	const p = c.get("principal");
	if (localTransportIdentity() && p?.osIdentity) return p;
	if (
		p &&
		p.kind === "user" &&
		p.role === "admin" &&
		p.permissions.has("admin") &&
		p.credential.kind === "session" &&
		browserConversionRequest(c) === "trusted"
	)
		return p;
	throw new IdentityError(
		403,
		"host_operation_local_only",
		"Remote access is changed on the machine that runs Signet: run signet remote there, or open the dashboard on that machine.",
	);
}

function remoteOperator(c: Context, mode: string) {
	if (mode === "team") return hostOperator(c);
	const p = c.get("principal");
	if (p && (localTransportIdentity() || browserConversionRequest(c) === "trusted")) return p;
	throw new IdentityError(
		403,
		"host_operation_local_only",
		"Remote access is changed on the machine that runs Signet: run signet remote there, or open the dashboard on that machine.",
	);
}

export function registerRemoteAccessRoutes(app: Hono, agentsDir: string, config: () => AuthConfig, port: number): void {
	const context: RemoteAccessContext = { workspace: agentsDir, port };
	app.get(
		"/api/org/remote",
		handler(async (c) => {
			remoteOperator(c, config().mode);
			return c.json(await remoteAccessStatus(context));
		}),
	);
	app.post(
		"/api/org/remote/enable",
		handler(async (c) => {
			requireOrganizationMode(config().mode);
			const p = hostOperator(c);
			c.header("Cache-Control", "no-store");
			return c.json(await enableRemoteAccess(p, context, await jsonBody(c)()));
		}),
	);
	app.post(
		"/api/org/remote/disable",
		handler(async (c) => {
			const mode = config().mode;
			const p = remoteOperator(c, mode);
			return c.json(await disableRemoteAccess(p, context, mode));
		}),
	);
	app.post(
		"/api/org/remote/probe",
		handler(async (c) => {
			requireOrganizationMode(config().mode);
			return c.json(acceptProbe(await jsonBody(c)(), (trusted) => computeRequestNetwork(c, trusted)));
		}),
	);
}
