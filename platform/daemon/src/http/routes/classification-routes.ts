import { failure } from "../../auth/identity-middleware";
import { classifyCoreIsolationError } from "../../auth/write-destination";
import { attemptAsync } from "@signet/core";
import type {
	ClassificationDefinition,
	ClassificationItemsPage,
	ClassificationRead,
	IsolationPrincipal,
} from "@signet/core-binding";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { isolationPrincipal } from "../../auth/principal";
import {
	classificationCall,
	executeClassificationJob,
	reportingUnknownOutcome,
	mutation,
	type ClassificationCall,
} from "../../memory/classifications/classifications";

const person = z.object({ kind: z.enum(["user", "group"]), id: z.string().min(1).max(200) }).strict();
const target = z
	.object({
		kind: z.enum(["memory", "session", "source", "agent"]),
		id: z.string().min(1).max(4096),
		agentId: z.string().min(1).max(200),
	})
	.strict();
const create = z
	.object({
		name: z.string().trim().min(1).max(200),
		color: z.string().max(64).optional(),
		description: z.string().max(4096).optional(),
		audience: z.array(person).max(1000),
		appliers: z.array(person).max(1000).optional(),
	})
	.strict();
const update = create
	.pick({ name: true, color: true, description: true })
	.partial()
	.extend({ archived: z.boolean().optional() })
	.strict();
export interface ClassificationRoutesOptions {
	readonly call?: ClassificationCall;
}
function definition(row: ClassificationDefinition) {
	return {
		id: row.id,
		name: row.name,
		color: row.color,
		description: row.description,
		created_by: row.createdBy,
		created_at: row.createdAt,
		updated_at: row.updatedAt,
		archived_at: row.archivedAt,
		...(row.audience ? { audience: row.audience, appliers: row.appliers } : {}),
	};
}
function items(page: ClassificationItemsPage) {
	return {
		items: page.items.map((item) => ({
			target_kind: item.targetKind,
			target_id: item.targetId,
			agent_id: item.agentId,
			...(item.memory ? { memory: item.memory } : {}),
		})),
		nextCursor: page.nextCursor,
	};
}
function text(value: string | null | undefined) {
	if (value === undefined) return null;
	return value === null ? { kind: "clear" as const } : { kind: "set" as const, value };
}
export function registerClassificationRoutes(parent: Hono, options: ClassificationRoutesOptions = {}): void {
	const app = new Hono();
	const call: ClassificationCall = options.call ?? classificationCall;
	const reply = (value: unknown, status = 200): Response => {
		const response = Response.json(value, { status });
		if (status === 401) response.headers.set("WWW-Authenticate", "Bearer");
		return response;
	};
	const caller = (
		c: Context,
	): {
		principal: IsolationPrincipal;
		boundAgentId: string | null;
		projects: readonly string[] | null;
		canClassify: boolean;
	} => {
		const p = c.get("principal");
		if (!p || p.kind === "legacy" || (p.kind === "user" && p.userId === null)) throw new Error("unauthorized");
		return {
			principal: isolationPrincipal(p),
			boundAgentId: p.boundAgentId,
			projects: p.allowedProjects,
			canClassify: (p.kind === "local" && !p.osIdentity) || p.permissions.has("classify"),
		};
	};
	const reader = (a: ReturnType<typeof caller>) => ({
		principal: a.principal,
		requestedReach: a.boundAgentId ? { kind: "own" as const, agentId: a.boundAgentId } : { kind: "all" as const },
		projects: a.projects === null ? null : [...a.projects],
		now: new Date().toISOString(),
	});
	const read = (a: ReturnType<typeof caller>, body: ClassificationRead) =>
		call({ op: "classification.read", payload: { reader: reader(a), read: body } });
	app.onError((error, c) => {
		const denied = classifyCoreIsolationError(error);
		if (denied) return failure(c, denied);
		const reason = error.message;
		if (reason === "not_found") return reply({ error: "Not found" }, 404);
		if (reason === "unauthorized") return reply({ error: "Unauthorized", reason: "missing_credential" }, 401);
		if (
			reason === "permission" ||
			reason === "not_owner" ||
			reason === "agent_binding_conflict" ||
			reason === "agent_not_permitted" ||
			reason === "org_policy" ||
			reason === "project_not_permitted"
		)
			return reply({ error: "Forbidden", reason }, 403);
		if (error instanceof z.ZodError) return reply({ error: "Invalid request", reason: "invalid_request" }, 400);
		if (
			[
				"archived_classification",
				"principal_not_found",
				"name_conflict",
				"job_not_pending",
				"classification_pending_timeout",
				"classification_reversal_required",
				"supersede_restore_failed",
			].includes(reason)
		)
			return reply({ error: reason }, 409);
		if (
			["invalid_cursor", "invalid_job", "too_many_principals", "unsupported_classification_operation"].includes(
				reason,
			) ||
			error instanceof SyntaxError
		)
			return reply(
				{ error: "Invalid request", reason: error instanceof SyntaxError ? "invalid_request" : reason },
				400,
			);
		throw error;
	});
	app.post("/api/classifications/jobs/:jobId/cancel", async (c) => {
		const a = caller(c);
		if (!a.canClassify) throw Error("permission");
		const jobId = z.string().min(1).max(200).parse(c.req.param("jobId"));
		const cancel = async () => {
			const response = await reportingUnknownOutcome(() =>
				call(mutation({ op: "cancel", principal: a.principal, jobId })),
			);
			if (response.op !== "cancel") throw new Error("classification_response_mismatch");
			return response.result;
		};
		const receipt = await cancel();
		if (c.req.query("wait") === "1") {
			await executeClassificationJob(receipt.jobId, null, call);
			try {
				return reply(await cancel());
			} catch (error) {
				if (!(error instanceof Error) || error.message !== "job_not_pending") throw error;
				return reply({ ...receipt, status: "complete" });
			}
		}
		void attemptAsync(() => executeClassificationJob(receipt.jobId, null, call));
		return reply(receipt, 202);
	});
	app.get("/api/classifications", async (c) => {
		const a = caller(c);
		const response = await read(a, { op: "list", includePrincipals: a.canClassify });
		if (response.op !== "list") throw new Error("classification_response_mismatch");
		return reply(response.result.map(definition));
	});
	app.get("/api/classifications/:id", async (c) => {
		const a = caller(c);
		const response = await read(a, { op: "get", id: c.req.param("id"), includePrincipals: a.canClassify });
		if (response.op !== "get") throw new Error("classification_response_mismatch");
		return reply(definition(response.result));
	});
	app.post("/api/classifications", async (c) => {
		const a = caller(c);
		if (!a.canClassify) throw new Error("permission");
		const body = create.parse(await c.req.json());
		const response = await call(
			mutation({
				op: "create",
				principal: a.principal,
				name: body.name,
				color: body.color ?? null,
				description: body.description ?? null,
				audience: body.audience,
				appliers: body.appliers ?? [],
			}),
		);
		if (response.op !== "create") throw new Error("classification_response_mismatch");
		return reply(response.result, 201);
	});
	app.patch("/api/classifications/:id", async (c) => {
		const a = caller(c);
		if (!a.canClassify) throw new Error("permission");
		const body = update.parse(await c.req.json());
		await call(
			mutation({
				op: "update",
				principal: a.principal,
				id: c.req.param("id"),
				name: body.name ?? null,
				color: text(body.color),
				description: text(body.description),
				archived: body.archived ?? null,
			}),
		);
		return reply({ ok: true });
	});
	for (const audienceOp of ["audience", "appliers"] as const)
		app.put(`/api/classifications/:id/${audienceOp}`, async (c) => {
			const a = caller(c);
			if (!a.canClassify) throw new Error("permission");
			const principals = z
				.array(person)
				.max(1000)
				.parse(await c.req.json());
			await call(mutation({ op: audienceOp, principal: a.principal, id: c.req.param("id"), principals }));
			return reply({ ok: true });
		});
	app.post("/api/classifications/:id/preview", async (c) => {
		const a = caller(c);
		const body = z
			.object({ target })
			.strict()
			.parse(await c.req.json());
		const response = await read(a, { op: "preview", id: c.req.param("id"), target: body.target });
		if (response.op !== "preview") throw new Error("classification_response_mismatch");
		return reply(response.result);
	});
	for (const op of ["apply", "remove"] as const)
		app.post(`/api/classifications/:id/${op}`, async (c) => {
			const a = caller(c);
			const principal =
				a.principal.kind === "user" && a.principal.compliance && !a.canClassify
					? { ...a.principal, compliance: false }
					: a.principal;
			if (a.principal.kind === "user" && a.principal.compliance && !a.canClassify) throw new Error("permission");
			const body = z
				.object({ target })
				.strict()
				.parse(await c.req.json());
			const response = await reportingUnknownOutcome(() =>
				call(
					mutation({ op: "enqueue", principal, id: c.req.param("id"), target: body.target, remove: op === "remove" }),
				),
			);
			if (response.op !== "enqueue") throw new Error("classification_response_mismatch");
			const job = { jobId: response.result.jobId };
			if (c.req.query("wait") === "1") await executeClassificationJob(job.jobId, null, call);
			else void attemptAsync(() => executeClassificationJob(job.jobId, null, call));
			return reply(job, 202);
		});
	app.get("/api/classifications/:id/items", async (c) => {
		const a = caller(c);
		const response = await read(a, { op: "items", id: c.req.param("id"), cursor: c.req.query("cursor") ?? null });
		if (response.op !== "items") throw new Error("classification_response_mismatch");
		return reply(items(response.result));
	});
	parent.route("/", app);
}
