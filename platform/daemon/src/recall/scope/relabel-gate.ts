import type { ReaderInput } from "@signet/core-binding";
import type { Context, MiddlewareHandler } from "hono";
import { organizationReadRequest } from "../../auth/agent-access";
import { readPendingResponse } from "../../db/integrity/read-pending";
import { relabelMarker } from "./read-scope";

declare module "hono" {
	interface ContextVariableMap {
		relabelRead: { readonly reader: ReaderInput; readonly memoryId: string | null; readonly marker: string };
	}
}

export async function gateRelabelRead(c: Context, reader: ReaderInput): Promise<void> {
	if (!organizationReadRequest(c.req.method, c.req.path)) return;
	const memoryId = /^(?:\/api)?\/memory\/([^/]+)$/.exec(c.req.path)?.[1];
	const point = memoryId && !["search", "recall"].includes(memoryId) ? decodeURIComponent(memoryId) : null;
	c.set("relabelRead", { reader, memoryId: point, marker: await relabelMarker(reader, point) });
}

export const recheckRelabelRead: MiddlewareHandler = async (c, next) => {
	await next();
	const read = c.get("relabelRead");
	if (!read || !c.res.ok) return;
	try {
		if ((await relabelMarker(read.reader, read.memoryId)) !== read.marker) throw new Error("classification_pending");
	} catch (error) {
		const pending = readPendingResponse(error, c);
		if (!pending) throw error;
		c.res = undefined;
		c.res = pending;
	}
};
