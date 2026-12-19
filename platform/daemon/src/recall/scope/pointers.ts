import type { JsonValue, ProjectedValue, ReaderInput } from "@signet/core-binding";
import type { MiddlewareHandler } from "hono";
import { getDbAccessor } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
declare module "hono" {
	interface ContextVariableMap {
		readResponseReader: ReaderInput;
		readPointersRedacted: boolean;
	}
}

function json(value: unknown): JsonValue {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean")
		return value;
	if (Array.isArray(value)) return value.map(json);
	if (typeof value !== "object") throw new Error("Response is not JSON");
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, json(item)]));
}

export async function redactReadPointers(
	value: unknown,
	reader: ReaderInput,
	organizationMode = true,
): Promise<JsonValue> {
	const owner = await getDbOwnerForAccessor(getDbAccessor());
	const projected = await owner.submit<ProjectedValue>(
		{
			kind: "content_read",
			command: { op: "content.redactPointers", payload: { reader, value: json(value), organizationMode } },
		},
		{ operation: "content.redactPointers", lane: "read", deadlineMs: 5000, estimatedWorkUnits: 500 },
	).result;
	return projected.value;
}

export const readPointerMiddleware: MiddlewareHandler = async (c, next) => {
	await next();
	const reader = c.get("readResponseReader");
	if (
		c.req.method !== "GET" ||
		!reader ||
		c.get("readPointersRedacted") ||
		!c.res.ok ||
		!c.res.headers.get("content-type")?.includes("application/json")
	)
		return;
	const value: unknown = await c.res.json();
	const result = await redactReadPointers(value, reader, Boolean(c.get("organization")));
	const headers = new Headers(c.res.headers);
	headers.delete("content-length");
	c.res = new Response(JSON.stringify(result), { status: c.res.status, headers });
	c.set("readPointersRedacted", true);
};
