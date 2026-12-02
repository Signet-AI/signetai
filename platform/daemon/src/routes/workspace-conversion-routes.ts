import type { Context, Hono } from "hono";
import { z } from "zod";
import { isLoopbackRequest } from "../auth/middleware";
import { IdentityError } from "../auth/organization-store";
import { failure } from "../auth/identity-middleware";
import { localEndpointStatus, localTransportIdentity } from "../local-endpoint";
import { jsonBody } from "../request-body";
import {
	acknowledgeConversion,
	commitWorkspaceConversion,
	controlTokenMatches,
	conversionStatusView,
	cutoverConversion,
	prepareConversion,
	retryLabeling,
	revertConversion,
} from "../workspace-conversion";
import { readConversionJob, readLatestConversionJob } from "../workspace-conversion-owner";

type Admission = "prepare" | "commit" | "control";

async function admit(c: Context, admission: Admission, jobId?: string): Promise<void> {
	if (localTransportIdentity()) return;
	if (localEndpointStatus().status === "available")
		throw new IdentityError(
			403,
			"host_operation_local_only",
			"Run signet org convert on this machine; it uses the private socket",
		);
	if (!isLoopbackRequest(c) || c.req.header("origin"))
		throw new IdentityError(403, "host_operation_local_only", "Conversion is only accepted from this machine");
	if (admission !== "control") return;
	const job = jobId ? await readConversionJob(jobId) : await readLatestConversionJob();
	if (!job || !controlTokenMatches(job, c.req.header("x-signet-conversion-token")))
		throw new IdentityError(403, "host_operation_local_only");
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
): void {
	app.get(
		"/api/org/convert",
		handler(async (c) => {
			const latest = await readLatestConversionJob();
			await admit(c, latest ? "control" : "prepare");
			if (!latest) return c.json({ conversion: null });
			return c.json({ conversion: await conversionStatusView(latest.id, authMode()) });
		}),
	);
	app.get(
		"/api/org/convert/:id",
		handler(async (c) => {
			const jobId = c.req.param("id") ?? "";
			await admit(c, "control", jobId);
			const view = await conversionStatusView(jobId, authMode());
			if (!view) throw new IdentityError(404, "not_found");
			return c.json(view);
		}),
	);
	app.post(
		"/api/org/convert/prepare",
		handler(async (c) => {
			await admit(c, "prepare");
			const prepared = await prepareConversion(agentsDir, authMode(), await jsonBody(c)());
			if (!("setupToken" in prepared) || localTransportIdentity()) return c.json(prepared);
			const { setupToken: _token, ...visible } = prepared;
			return c.json(visible);
		}),
	);
	app.post(
		"/api/org/convert/:id/commit",
		handler(async (c) => {
			await admit(c, "commit");
			c.header("Cache-Control", "no-store");
			return c.json(
				await commitWorkspaceConversion(agentsDir, authMode(), c.req.param("id") ?? "", await jsonBody(c)()),
			);
		}),
	);
	app.post(
		"/api/org/convert/:id/ack",
		handler(async (c) => {
			const jobId = c.req.param("id") ?? "";
			await admit(c, "control", jobId);
			return c.json(await acknowledgeConversion(jobId, await jsonBody(c)()));
		}),
	);
	app.post(
		"/api/org/convert/:id/cutover",
		handler(async (c) => {
			const jobId = c.req.param("id") ?? "";
			await admit(c, "control", jobId);
			return c.json(await cutoverConversion(agentsDir, jobId));
		}),
	);
	app.post(
		"/api/org/convert/:id/labeling/retry",
		handler(async (c) => {
			const jobId = c.req.param("id") ?? "";
			await admit(c, "control", jobId);
			return c.json(await retryLabeling(jobId, authMode()));
		}),
	);
	app.post(
		"/api/org/convert/:id/revert",
		handler(async (c) => {
			const jobId = c.req.param("id") ?? "";
			await admit(c, "control", jobId);
			return c.json(await revertConversion(agentsDir, jobId));
		}),
	);
}
