import { type JsonValue, type ReaderInput, type RedactedValue, redactUnreferencedPointers } from "@signet/core-binding";
import type { Context, MiddlewareHandler } from "hono";
import { getDbAccessor } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";
declare module "hono" {
	interface ContextVariableMap {
		readResponseReader: ReaderInput;
		readPointersRedacted: boolean;
	}
}

export interface PointerRedaction {
	readonly reader: ReaderInput;
	readonly organizationMode: boolean;
}

function json(value: unknown): JsonValue {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean")
		return value;
	if (Array.isArray(value)) return value.map(json);
	if (typeof value !== "object") throw new Error("Response is not JSON");
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, json(item)]));
}

export function inOriginalOrder(original: JsonValue, projected: JsonValue): JsonValue {
	if (Array.isArray(original) && Array.isArray(projected))
		return projected.map((item, index) => inOriginalOrder(original[index] ?? null, item));
	if (
		typeof original !== "object" ||
		original === null ||
		Array.isArray(original) ||
		typeof projected !== "object" ||
		projected === null ||
		Array.isArray(projected)
	)
		return projected;
	const ordered: Record<string, JsonValue> = {};
	for (const key of Object.keys(original))
		if (Object.hasOwn(projected, key)) ordered[key] = inOriginalOrder(original[key] ?? null, projected[key] ?? null);
	for (const key of Object.keys(projected)) if (!Object.hasOwn(ordered, key)) ordered[key] = projected[key] ?? null;
	return ordered;
}

export function pointerRedactionCommand(value: unknown, redaction: PointerRedaction) {
	const input = json(value);
	return {
		input,
		command: {
			op: "content.redactPointers" as const,
			payload: { reader: redaction.reader, value: input, organizationMode: redaction.organizationMode },
		},
	};
}

export function redactedResponse(input: JsonValue, projected: unknown): JsonValue {
	if (typeof projected !== "object" || projected === null || !Object.hasOwn(projected, "complete"))
		throw new Error("Invalid pointer redaction response");
	return Object.hasOwn(projected, "value") ? inOriginalOrder(input, json(Reflect.get(projected, "value"))) : input;
}

export function responsePointerRedaction(c: Context): PointerRedaction | undefined {
	const reader = c.get("readResponseReader");
	return reader ? { reader, organizationMode: Boolean(c.get("organization")) } : undefined;
}

export async function redactReadPointers(
	input: JsonValue,
	reader: ReaderInput,
	organizationMode = true,
): Promise<JsonValue> {
	let projected = redactUnreferencedPointers(input, organizationMode);
	if (projected === null) {
		const owner = await getDbOwnerForAccessor(getDbAccessor());
		const { command } = pointerRedactionCommand(input, { reader, organizationMode });
		projected = await owner.submit<RedactedValue>(
			{ kind: "content_read", command },
			{ operation: "content.redactPointers", lane: "read", deadlineMs: 5000, estimatedWorkUnits: 500 },
		).result;
	}
	return projected.value === undefined ? input : inOriginalOrder(input, projected.value);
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
	const input = json(await c.res.clone().json());
	const result = await redactReadPointers(input, reader, Boolean(c.get("organization")));
	c.set("readPointersRedacted", true);
	if (result === input) return;
	const headers = new Headers(c.res.headers);
	headers.delete("content-length");
	c.res = new Response(JSON.stringify(result), { status: c.res.status, headers });
};
