import { type JsonValue, type ReaderInput, redactUnreferencedJson } from "@signet/core-binding";
import type { Context, MiddlewareHandler } from "hono";
import { getDbAccessor } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";

const MAX_INLINE_POINTER_BYTES = 16 * 1024;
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
	if (typeof original === "number" && typeof projected === "number") return original;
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
	const ordered: Record<string, JsonValue> = Object.create(null);
	for (const key of Object.keys(original))
		if (Object.hasOwn(projected, key)) ordered[key] = inOriginalOrder(original[key] ?? null, projected[key] ?? null);
	for (const key of Object.keys(projected)) if (!Object.hasOwn(ordered, key)) ordered[key] = projected[key] ?? null;
	return ordered;
}

export function pointerRedactionCommand(value: JsonValue, redaction: PointerRedaction) {
	return {
		op: "content.redactPointers" as const,
		payload: { reader: redaction.reader, value, organizationMode: redaction.organizationMode },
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
	body: string,
	reader: ReaderInput,
	organizationMode = true,
): Promise<string | null> {
	if (body.length <= MAX_INLINE_POINTER_BYTES && Buffer.byteLength(body) <= MAX_INLINE_POINTER_BYTES) {
		const projected = redactUnreferencedJson(body, organizationMode);
		if (projected !== null)
			return projected.value === undefined ? null : JSON.stringify(inOriginalOrder(JSON.parse(body), projected.value));
	}
	const owner = await getDbOwnerForAccessor(getDbAccessor());
	return await owner.submit<string | null>(
		{ kind: "content_read", body, redaction: { reader, organizationMode } },
		{ operation: "content.redactPointers", lane: "read", deadlineMs: 5000, estimatedWorkUnits: 500 },
	).result;
}

export function redactPointerValue(
	input: JsonValue,
	redaction: PointerRedaction,
	isolate: (command: ReturnType<typeof pointerRedactionCommand>) => unknown,
): JsonValue {
	return redactedResponse(input, isolate(pointerRedactionCommand(input, redaction)));
}

export function redactResponseJson(
	body: string,
	redaction: PointerRedaction,
	isolate: (command: ReturnType<typeof pointerRedactionCommand>) => unknown,
): string | null {
	const input: JsonValue = JSON.parse(body);
	const result = redactPointerValue(input, redaction, isolate);
	return result === input ? null : JSON.stringify(result);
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
	const replacement = await redactReadPointers(await c.res.clone().text(), reader, Boolean(c.get("organization")));
	c.set("readPointersRedacted", true);
	if (replacement === null) return;
	const headers = new Headers(c.res.headers);
	headers.delete("content-length");
	c.res = new Response(replacement, { status: c.res.status, headers });
};
