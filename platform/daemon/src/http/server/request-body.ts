import type * as Wire from "@signet/core-binding";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import components from "../../../../core/binding/generated/openapi-components.json";
import { respondInvalid } from "./outcome";

declare module "hono" {
	interface ContextVariableMap {
		parsedJsonBody: unknown;
		jsonBodyParsed: boolean;
	}
}
export class JsonBodyError extends Error {
	constructor(
		readonly status: 400 | 415,
		readonly reason: string,
	) {
		super(reason);
	}
}
export const RAW_BODY_ROUTES = [
	{ method: "PATCH", path: "/api/hooks/session-end/uploads/:id" },
	{ method: "PUT", path: "/api/sources/imports/:jobId/files/:fileId" },
	{ method: "PATCH", path: "/api/sources/imports/:jobId/files/:fileId" },
	{ method: "POST", path: "/api/sources/import", contentType: "multipart/form-data" },
	{ method: "ALL", path: "/mcp" },
] as const;
export function streamedRequestBody(c: Context): boolean {
	return RAW_BODY_ROUTES.some(
		(route) =>
			(route.method === "ALL" || route.method === c.req.method) &&
			route.path.split("/").length === c.req.path.split("/").length &&
			route.path
				.split("/")
				.every((part, i) =>
					part.startsWith(":") ? Boolean(c.req.path.split("/")[i]) : part === c.req.path.split("/")[i],
				) &&
			(!("contentType" in route) ||
				route.contentType === c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase()),
	);
}
export async function prepareJsonBody(c: Context): Promise<void> {
	if (c.get("jsonBodyParsed") || streamedRequestBody(c) || !["POST", "PUT", "PATCH", "DELETE"].includes(c.req.method))
		return;
	const text = await c.req.text();
	const json = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json";
	if (text.length && !json) throw new JsonBodyError(415, "unsupported_media_type");
	if (!json && text.length) return;
	let parsed: unknown = {};
	if (text.length) {
		try {
			parsed = JSON.parse(text);
		} catch {
			throw new JsonBodyError(400, "invalid_request");
		}
	}
	c.set("parsedJsonBody", parsed);
	c.set("jsonBodyParsed", true);
}
export function jsonBody(c: Context) {
	function read<T = Record<string, unknown>>(): Promise<T>;
	async function read(): Promise<unknown> {
		await prepareJsonBody(c);
		if (c.get("jsonBodyParsed")) return c.get("parsedJsonBody");
		const text = await c.req.text();
		const parsed: unknown = text.length ? JSON.parse(text) : {};
		c.set("parsedJsonBody", parsed);
		c.set("jsonBodyParsed", true);
		return parsed;
	}
	return read;
}

export interface RequestBodies {
	readonly ApiKeyCreateBody: Wire.ApiKeyCreateBody;
	readonly BackfillHintsBody: Wire.BackfillHintsBody;
	readonly CheckFtsBody: Wire.CheckFtsBody;
	readonly MigrationVerifyBody: Wire.MigrationVerifyBody;
	readonly ReembedBody: Wire.ReembedBody;
	readonly ReembedMigrationBody: Wire.ReembedMigrationBody;
	readonly VectorRepairBody: Wire.VectorRepairBody;
	readonly DeduplicateBody: Wire.DeduplicateBody;
	readonly PruneChunkGroupsBody: Wire.PruneChunkGroupsBody;
	readonly PruneEntitiesBody: Wire.PruneEntitiesBody;
	readonly PruneGenericEntitiesBody: Wire.PruneGenericEntitiesBody;
	readonly KeysetRepairBody: Wire.KeysetRepairBody;
	readonly IdSelectionBody: Wire.IdSelectionBody;
	readonly TroubleshootExecBody: Wire.TroubleshootExecBody;
	readonly QueueRepairBody: Wire.QueueRepairBody;
}

const definitions = JSON.stringify(components.schemas).replaceAll("#/components/schemas/", "#/$defs/");
const schemas = new Map<string, z.ZodType>();

export function coreSchema(name: string): z.ZodType {
	const cached = schemas.get(name);
	if (cached) return cached;
	const schema = z.fromJSONSchema({ $ref: `#/$defs/${name}`, $defs: JSON.parse(definitions) });
	schemas.set(name, schema);
	return schema;
}

function conforms<K extends keyof RequestBodies>(
	name: K,
	value: unknown,
	issues: z.core.$ZodIssue[],
): value is RequestBodies[K] {
	const result = coreSchema(name).safeParse(value);
	if (!result.success) issues.push(...result.error.issues);
	return result.success;
}

export async function decodeBody<K extends keyof RequestBodies>(c: Context, name: K): Promise<RequestBodies[K]> {
	let value: unknown;
	try {
		value = await jsonBody(c)();
	} catch (error) {
		if (error instanceof JsonBodyError && error.status === 400)
			throw new HTTPException(400, { res: respondInvalid(c, "", error.reason) });
		throw error;
	}
	const issues: z.core.$ZodIssue[] = [];
	if (conforms(name, value, issues)) return value;
	const issue = issues[0];
	const field = issue?.path.map(String).join(".") ?? "";
	const unknown = issue?.code === "unrecognized_keys" ? issue.keys.join(", ") : undefined;
	throw new HTTPException(400, {
		res: respondInvalid(c, unknown ?? field, unknown ? "unknown field" : (issue?.message ?? "invalid request body")),
	});
}
