import { type ReadScope, redactCredentials } from "@signet/core";
import type { ReadDb } from "../../db/owner/accessor";
import { tableExists } from "../../db/owner/helpers";
import { formatRecoveryDigest } from "../../sessions/checkpoints";
import {
	transcriptBytesSql,
	transcriptReadableSql,
	transcriptTailSql,
} from "../../transcripts/store/transcript-reader";
import { derivedScopeSql, evidenceScopeSql } from "../../recall/scope/tables";

const INHERITED_DIGEST_CHARS = 2_000;
const REDACTION_CONTEXT_BYTES = 4096;
const PRIVATE_KEY_END = /-----END (?:[A-Z]+ )*PRIVATE KEY-----/;
const CUT_CREDENTIAL_ENDED = /\s\S+\s+\S+\s/;
const transcriptColumns = { memory: null, session: "session_key", source: "source_id" } as const;

export interface SubagentContextRequest {
	readonly harness: string;
	readonly project?: string;
	readonly sessionKey?: string;
	readonly agentId: string;
	readonly harnessAgentId?: string;
	readonly parentSessionKey?: string;
	readonly parentKey?: string;
	readonly parentId?: string;
	readonly parentID?: string;
}

export interface SubagentContextConfig {
	readonly inheritContext: boolean;
	readonly tailChars: number;
}

export interface ParentSessionRef {
	readonly sessionKey: string;
	readonly agentId: string;
	readonly source: "explicit" | "openclaw" | "claude-code";
}

function cleanString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function columnExists(db: ReadDb, table: string, column: string): boolean {
	const rows = db.prepare(`PRAGMA table_info(${table})`).all() as ReadonlyArray<Record<string, unknown>>;
	return rows.some((row) => row.name === column);
}

function timestampExpr(db: ReadDb, alias: string): string {
	return columnExists(db, "session_transcripts", "updated_at")
		? `COALESCE(${alias}.updated_at, ${alias}.created_at)`
		: `${alias}.created_at`;
}

export function parentSessionKeyFromOpenClaw(sessionKey: string | undefined): string | undefined {
	const parts = cleanString(sessionKey)?.split(":") ?? [];
	if (parts.length < 4) return undefined;
	if (parts[0] !== "agent" || !parts[1] || parts[2] !== "subagent") return undefined;
	return `agent:${parts[1]}:main`;
}

function explicitParentSessionKey(req: SubagentContextRequest): string | undefined {
	return (
		cleanString(req.parentSessionKey) ??
		cleanString(req.parentKey) ??
		cleanString(req.parentId) ??
		cleanString(req.parentID)
	);
}

export function resolveParentSession(
	db: ReadDb,
	req: SubagentContextRequest,
	scope: ReadScope,
): ParentSessionRef | null {
	const current = cleanString(req.sessionKey);
	const explicit = explicitParentSessionKey(req);
	if (explicit && explicit !== current) {
		return { sessionKey: explicit, agentId: req.agentId, source: "explicit" };
	}

	const openclaw = parentSessionKeyFromOpenClaw(current);
	if (openclaw && openclaw !== current) {
		return { sessionKey: openclaw, agentId: req.agentId, source: "openclaw" };
	}

	if (req.harness !== "claude-code") return null;
	if (!cleanString(req.harnessAgentId) || !current || !cleanString(req.project)) return null;
	if (!tableExists(db, "session_transcripts")) return null;

	const seen = timestampExpr(db, "st");
	const readable = evidenceScopeSql("st", scope, transcriptColumns);
	const row = db
		.prepare(
			`SELECT st.session_key
			 FROM session_transcripts st
			 WHERE st.agent_id = ?
			   AND st.harness = ?
			   AND st.project = ?
			   AND ${transcriptReadableSql("st")}
			   AND st.session_key != ?${readable.sql}
			 ORDER BY ${seen} DESC, st.created_at DESC, st.rowid DESC
			 LIMIT 1`,
		)
		.get(req.agentId, req.harness, req.project, current, ...readable.args) as { session_key: string } | undefined;

	return row?.session_key ? { sessionKey: row.session_key, agentId: req.agentId, source: "claude-code" } : null;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.map(cleanString).filter((value): value is string => value !== undefined);
	} catch {
		return [];
	}
}

function latestCheckpoint(
	db: ReadDb,
	parent: ParentSessionRef,
	scope: ReadScope,
): {
	readonly digest: string;
	readonly focal_entity_ids: string | null;
	readonly focal_entity_names: string | null;
} | null {
	if (!tableExists(db, "session_checkpoints")) return null;
	const readable = evidenceScopeSql("cp", scope, { checkpoint: true });
	return (
		(db
			.prepare(
				`SELECT cp.digest, cp.focal_entity_ids, cp.focal_entity_names
				 FROM session_checkpoints cp
				 WHERE cp.session_key = ? AND cp.agent_id = ?${readable.sql}
				 ORDER BY cp.created_at DESC, cp.rowid DESC
				 LIMIT 1`,
			)
			.get(parent.sessionKey, parent.agentId, ...readable.args) as
			| {
					readonly digest: string;
					readonly focal_entity_ids: string | null;
					readonly focal_entity_names: string | null;
			  }
			| undefined) ?? null
	);
}

function transcriptTail(db: ReadDb, parent: ParentSessionRef, tailChars: number, scope: ReadScope): string {
	if (tailChars <= 0 || !tableExists(db, "session_transcripts")) return "";
	const readable = evidenceScopeSql("st", scope, transcriptColumns);
	const read = db.prepare(
		`SELECT ${transcriptBytesSql("st")} AS bytes, ${transcriptTailSql("st", "wanted.bytes")} AS tail
		 FROM session_transcripts st CROSS JOIN (SELECT ? AS bytes) wanted
		 WHERE st.agent_id = ? AND st.session_key = ? AND ${transcriptReadableSql("st")}${readable.sql} LIMIT 1`,
	);
	for (let bytes = tailChars * 3 + REDACTION_CONTEXT_BYTES; ; bytes *= 4) {
		const row = read.get(bytes, parent.agentId, parent.sessionKey, ...readable.args) as
			| { readonly bytes: number; readonly tail: Uint8Array }
			| undefined;
		if (!row) return "";
		const complete = row.bytes <= bytes;
		let start = 0;
		while (!complete && ((row.tail[start] ?? 0) & 0xc0) === 0x80) start++;
		const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(row.tail.subarray(start));
		const content = redactCredentials(complete ? text.trim() : text.trimEnd());
		const cut = Math.max(0, content.length - tailChars);
		if (complete || (!PRIVATE_KEY_END.test(text) && CUT_CREDENTIAL_ENDED.test(content.slice(0, cut))))
			return content.slice(cut);
	}
}

function activeConstraints(
	db: ReadDb,
	agentId: string,
	entityIds: readonly string[],
	entityNames: readonly string[],
	scope: ReadScope,
): Array<{ readonly entityName: string; readonly content: string }> {
	if (entityIds.length === 0 && entityNames.length === 0) return [];
	if (!tableExists(db, "entities") || !tableExists(db, "entity_aspects") || !tableExists(db, "entity_attributes")) {
		return [];
	}

	const clauses: string[] = [];
	const args: unknown[] = [agentId];
	if (entityIds.length > 0) {
		clauses.push(`e.id IN (${entityIds.map(() => "?").join(", ")})`);
		args.push(...entityIds);
	}
	if (entityNames.length > 0) {
		const placeholders = entityNames.map(() => "?").join(", ");
		clauses.push(`(e.name IN (${placeholders}) OR e.canonical_name IN (${placeholders}))`);
		args.push(...entityNames, ...entityNames);
	}

	const entity = derivedScopeSql("e", scope, { memory: null, session: null, source: "source_id" });
	const aspect = derivedScopeSql("asp", scope, { memory: null, session: null, source: null });
	const attribute = derivedScopeSql("ea", scope, { memory: "memory_id", session: null, source: "source_id" });
	return db
		.prepare(
			`SELECT e.name AS entityName, ea.content
			 FROM entities e
			 JOIN entity_aspects asp ON asp.entity_id = e.id AND asp.agent_id = e.agent_id
			 JOIN entity_attributes ea ON ea.aspect_id = asp.id AND ea.agent_id = e.agent_id
			 WHERE e.agent_id = ?
			   AND (${clauses.join(" OR ")})
			   AND ea.kind = 'constraint'
			   AND COALESCE(ea.status, 'active') = 'active'${entity.sql}${aspect.sql}${attribute.sql}
			 ORDER BY COALESCE(ea.importance, 0) DESC, ea.updated_at DESC
			 LIMIT 8`,
		)
		.all(...args, ...entity.args, ...aspect.args, ...attribute.args) as Array<{
		readonly entityName: string;
		readonly content: string;
	}>;
}

export function assembleInheritedContextBlock(
	db: ReadDb,
	parent: ParentSessionRef,
	cfg: SubagentContextConfig,
	scope: ReadScope,
): string | null {
	if (!cfg.inheritContext) return null;

	const checkpoint = latestCheckpoint(db, parent, scope);
	const tail = transcriptTail(db, parent, Math.max(0, Math.trunc(cfg.tailChars)), scope).trim();
	if (!checkpoint && tail.length === 0) return null;

	const focalEntityIds = parseJsonStringArray(checkpoint?.focal_entity_ids);
	const focalEntityNames = parseJsonStringArray(checkpoint?.focal_entity_names);
	const constraints = activeConstraints(db, parent.agentId, focalEntityIds, focalEntityNames, scope);
	const lines = ["\n## Inherited from Parent Session\n", `Parent session: ${parent.sessionKey}`];

	if (checkpoint?.digest) {
		lines.push("\nCheckpoint:");
		lines.push(formatRecoveryDigest({ digest: redactCredentials(checkpoint.digest.trim()) }, INHERITED_DIGEST_CHARS));
	}
	if (tail.length > 0) {
		lines.push("\nRecent context:");
		lines.push(tail);
	}
	if (focalEntityNames.length > 0) {
		lines.push(`\nFocal entities: ${focalEntityNames.join(", ")}`);
	}
	if (constraints.length > 0) {
		lines.push("\nActive constraints:");
		for (const row of constraints) {
			lines.push(`- ${row.entityName}: ${redactCredentials(row.content)}`);
		}
	}

	return lines.join("\n");
}
