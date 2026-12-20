import type { JsonValue, ProjectedValue, ReaderInput } from "@signet/core-binding";
import type { Context, Hono } from "hono";
import { isolationPrincipal } from "../../auth/principal";
import { getDbAccessor } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
import { inOriginalOrder } from "./pointers";

function json(value: unknown): JsonValue {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean")
		return value;
	if (Array.isArray(value)) return value.map(json);
	if (typeof value !== "object") throw new Error("Response is not JSON");
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, json(item)]));
}

export async function projectPublicResponse(
	value: unknown,
	reader: ReaderInput,
	organizationMode: boolean,
): Promise<JsonValue> {
	const owner = await getDbOwnerForAccessor(getDbAccessor());
	const input = json(value);
	const projected = await owner.submit<ProjectedValue>(
		{
			kind: "content_read",
			command: { op: "content.publicResponse", payload: { reader, value: input, organizationMode } },
		},
		{ operation: "content.publicResponse", lane: "read", deadlineMs: 5000, estimatedWorkUnits: 500 },
	).result;
	return inOriginalOrder(input, projected.value);
}

export async function publicResponseValue(c: Context, value: unknown): Promise<JsonValue> {
	if (!c.get("organization")) return json(value);
	const reader = c.get("readResponseReader");
	if (!reader) throw new Error("read_scope_unresolved");
	return await projectPublicResponse(value, reader, true);
}

const internalColumns = new Set([
	"compartment_id",
	"content_hash",
	"normalized_content",
	"vector_clock",
	"idempotency_key",
	"rowid",
]);

export function isPublicReadColumn(name: string): boolean {
	return !internalColumns.has(name);
}

function callerReader(c: Context): ReaderInput | undefined {
	const principal = c.get("principal");
	if (!principal) return undefined;
	return {
		principal: isolationPrincipal(principal),
		requestedReach: principal.boundAgentId ? { kind: "own", agentId: principal.boundAgentId } : { kind: "all" },
		projects: principal.allowedProjects === null ? null : [...principal.allowedProjects],
		now: new Date().toISOString(),
	};
}

export function registerPublicReadResponse(app: Hono, path: string): void {
	app.use(path, async (c, next) => {
		await next();
		if (!c.get("organization")) return;
		const response = c.res;
		if (
			!response.headers.get("content-type")?.includes("application/json") ||
			response.status === 204 ||
			response.status === 304
		)
			return;
		const headers = new Headers(response.headers);
		headers.delete("content-length");
		const resolved = c.get("readResponseReader");
		if (!resolved && !response.ok) return;
		const reader = resolved ?? callerReader(c);
		if (!reader) {
			c.res = new Response(JSON.stringify({ error: "read scope unresolved", reason: "read_scope_unresolved" }), {
				status: 500,
				headers,
			});
			return;
		}
		const body = await projectPublicResponse(await response.clone().json(), reader, true);
		c.res = new Response(JSON.stringify(body), { status: response.status, headers });
	});
}
