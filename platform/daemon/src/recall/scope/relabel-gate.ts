import type { ReaderInput } from "@signet/core-binding";
import type { Context, MiddlewareHandler } from "hono";
import { organizationReadRequest } from "../../auth/agent-access";
import { readPendingResponse } from "../../db/integrity/read-pending";
import {
	type ReadScope,
	type RelabelRead,
	type RelabelWatch,
	relabelCheckpoint,
	relabeledSince,
	scopeReader,
	watchRelabel,
} from "./read-scope";

declare module "hono" {
	interface ContextVariableMap {
		relabelRead: { readonly reader: ReaderInput; readonly read: RelabelRead; readonly marker: string };
	}
}

export async function gateRelabelRead(c: Context, reader: ReaderInput): Promise<void> {
	if (!organizationReadRequest(c.req.method, c.req.path)) return;
	const memoryId = /^(?:\/api)?\/memory\/([^/]+)$/.exec(c.req.path)?.[1];
	const point = memoryId && !["search", "recall"].includes(memoryId) ? decodeURIComponent(memoryId) : null;
	const read = { memoryId: point };
	c.set("relabelRead", { reader, read, marker: await relabelCheckpoint(reader, read) });
}

function messageScope(scope: ReadScope, agentId: string | undefined): ReadScope {
	return agentId ? { ...scope, reach: { kind: "own", agentId } } : scope;
}

export async function gateMessageRead(c: Context, scope: ReadScope, agentId: string | undefined): Promise<void> {
	if (!scope.source || !("reader" in scope.source)) return;
	const reader = scopeReader(messageScope(scope, agentId));
	const read = { messages: true };
	c.set("relabelRead", { reader, read, marker: await relabelCheckpoint(reader, read) });
}

export async function watchMessages(scope: ReadScope, agentId: string): Promise<RelabelWatch> {
	const own = messageScope(scope, agentId);
	const messages = await watchRelabel(own, { messages: true });
	const memory = await watchRelabel(own);
	return {
		held: messages.held ?? memory.held,
		marker: messages.marker,
		unchanged: messages.unchanged,
		changed: async () => (await messages.changed()) ?? (await memory.changed()),
	};
}

export const recheckRelabelRead: MiddlewareHandler = async (c, next) => {
	await next();
	const read = c.get("relabelRead");
	if (!read || !c.res.ok) return;
	try {
		if (await relabeledSince(read.reader, read.read, read.marker)) throw new Error("classification_pending");
	} catch (error) {
		const pending = readPendingResponse(error, c);
		if (!pending) throw error;
		c.res = undefined;
		c.res = pending;
	}
};
