import type { SignetSourceEntry } from "@signet/core";
import type { Context, Hono } from "hono";
import { requirePermission } from "../../auth";
import type { SourceIndexJob } from "../../sources/lifecycle/source-runs";
import {
	decodeSourceChange,
	moveSource,
	movesSource,
	SOURCE_IDENTITY_CHANGED_ERROR,
	type SourceChange,
	sourceCapabilities,
	sourceChangeHostPath,
	updateSource,
	validateSourceMove,
} from "../../sources/lifecycle/update";
import { requireLocalHost } from "../server/host-route-guard";
import { jsonBody } from "../server/request-body";
import { authConfig } from "./state.js";

type SourceWriteIdentity = NonNullable<SignetSourceEntry["writeIdentity"]>;

const SOURCE_CHANGED_ERROR = "Source changed while this request was waiting; reload it and retry";

export interface SourceChangeRouteDeps {
	readonly agentsDir: string;
	readonly writer: (
		c: Context,
	) => { readonly ok: true; readonly identity: SourceWriteIdentity } | { readonly ok: false; readonly error: string };
	readonly find: (sourceId: string, agentId: string) => SignetSourceEntry | undefined;
	readonly denied: (c: Context, source: SignetSourceEntry) => boolean;
	readonly remove: (c: Context) => Promise<Response>;
	readonly lease: (c: Context, sourceId: string | undefined) => Promise<(() => void) | Response>;
	readonly refusal: (path: string, kind: "obsidian" | "discord", agentId: string) => Promise<string | undefined>;
	readonly index: (source: SignetSourceEntry) => SourceIndexJob | undefined;
	readonly present: (c: Context, source: SignetSourceEntry) => unknown;
}

export function registerSourceChangeRoutes(app: Hono, deps: SourceChangeRouteDeps): void {
	const target = (
		c: Context,
	): { readonly source: SignetSourceEntry; readonly identity: SourceWriteIdentity } | Response => {
		const writer = deps.writer(c);
		if (!writer.ok) return c.json({ error: writer.error }, 403);
		const source = deps.find(c.req.param("sourceId") ?? "", writer.identity.agentId);
		if (!source || (source.writeIdentity && source.writeIdentity.agentId !== writer.identity.agentId))
			return c.json({ error: "Source not found" }, 404);
		if (deps.denied(c, source)) return c.json({ error: "permission", required: "admin" }, 403);
		return { source, identity: writer.identity };
	};

	const unchanged = (c: Context, expected: SignetSourceEntry, identity: SourceWriteIdentity): Response | undefined => {
		const current = deps.find(expected.id, identity.agentId);
		if (!current || (current.writeIdentity && current.writeIdentity.agentId !== identity.agentId))
			return c.json({ error: "Source not found" }, 404);
		if (current.generation !== expected.generation) return c.json({ error: SOURCE_CHANGED_ERROR }, 409);
		return undefined;
	};

	app.post("/api/sources/:sourceId/reindex", async (c) => {
		const found = target(c);
		if (found instanceof Response) return found;
		if (!sourceCapabilities(found.source).reindex)
			return c.json({ error: `${found.source.kind} sources cannot be re-indexed` }, 409);
		return change(c, found.source, found.identity, decodeSourceChange(found.source.kind, {}));
	});

	app.patch("/api/sources/:sourceId", async (c) => {
		let body: unknown;
		try {
			body = await jsonBody(c)();
		} catch {
			return c.json({ error: "Invalid JSON body" }, 400);
		}
		const found = target(c);
		if (found instanceof Response) return found;
		return change(c, found.source, found.identity, decodeSourceChange(found.source.kind, body));
	});

	const change = async (
		c: Context,
		source: SignetSourceEntry,
		identity: SourceWriteIdentity,
		decoded: SourceChange | { readonly error: string },
	): Promise<Response> => {
		if ("error" in decoded) return c.json({ error: decoded.error }, 400);
		const path = sourceChangeHostPath(decoded);
		if (path !== undefined && (decoded.kind === "obsidian" || decoded.kind === "discord")) {
			const denied =
				requireLocalHost(c, "sources.filesystem") ??
				(await requirePermission("admin", authConfig)(c, () => Promise.resolve()));
			if (denied) return denied;
			const refusal = await deps.refusal(path, decoded.kind, identity.agentId);
			if (refusal) return c.json({ error: refusal }, 400);
		}
		if (movesSource(source, decoded)) return move(c, source, identity, decoded);
		const release = await deps.lease(c, source.id);
		if (typeof release !== "function") return release;
		try {
			const stale = unchanged(c, source, identity);
			if (stale) return stale;
			const result = updateSource(source, decoded, identity, deps.agentsDir);
			if (result.ok === false)
				return c.json({ error: result.error }, result.error === SOURCE_IDENTITY_CHANGED_ERROR ? 409 : 400);
			const job = deps.index(result.source);
			return c.json(
				{
					source: deps.present(c, result.source),
					created: result.created,
					queued: job !== undefined,
					job,
				},
				202,
			);
		} finally {
			release();
		}
	};

	const move = async (
		c: Context,
		source: SignetSourceEntry,
		identity: SourceWriteIdentity,
		decoded: SourceChange,
	): Promise<Response> => {
		const destination = validateSourceMove(source, decoded, deps.agentsDir);
		if (!destination.ok) return c.json({ error: destination.error }, destination.status);
		const available = await deps.lease(c, source.id);
		if (typeof available !== "function") return available;
		available();
		const stale = unchanged(c, source, identity);
		if (stale) return stale;
		const previous = await deps.remove(c);
		if (previous.status !== 200 && previous.status !== 202) return previous;
		const release = await deps.lease(c, destination.id);
		if (typeof release !== "function") return release;
		try {
			const result = moveSource(source, decoded, identity, deps.agentsDir);
			if (result.ok === false) return c.json({ error: result.error, previous: await previous.json() }, 400);
			const job = deps.index(result.source);
			return c.json(
				{
					source: deps.present(c, result.source),
					created: result.created,
					queued: job !== undefined,
					job,
					previous: await previous.json(),
				},
				202,
			);
		} finally {
			release();
		}
	};
}
