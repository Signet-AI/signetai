import type { ReaderInput } from "@signet/core-binding";
import type { Context, MiddlewareHandler } from "hono";
import { organizationReadRequest } from "../../auth/agent-access";
import { readPendingResponse } from "../../db/integrity/read-pending";
import { assertRelabelSettled } from "./read-scope";

declare module "hono" {
	interface ContextVariableMap {
		relabelReader: ReaderInput;
	}
}

export async function gateRelabelRead(c: Context, reader: ReaderInput): Promise<void> {
	if (!organizationReadRequest(c.req.method, c.req.path)) return;
	await assertRelabelSettled(reader);
	c.set("relabelReader", reader);
}

export const recheckRelabelRead: MiddlewareHandler = async (c, next) => {
	await next();
	const reader = c.get("relabelReader");
	if (!reader || !c.res.ok) return;
	try {
		await assertRelabelSettled(reader);
	} catch (error) {
		const pending = readPendingResponse(error, c);
		if (!pending) throw error;
		c.res = undefined;
		c.res = pending;
	}
};
