import {
	domainCall,
	dreamingPassPartition,
	type CoreHandle,
	type HeadPublicationPlan,
	type DreamingPartition,
} from "@signet/core-binding";
import { dreamingReadScope } from "../../recall/scope/read-scope";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { requireReadScope, attempt, type ReadScope, redactCredentials } from "@signet/core";
import { prepareTypedStatement, type WriteDb } from "../../db/owner/accessor";
import { MEMORY_HEAD_MAX_TOKENS, nativeHeadInput, type MemoryHeadCommitInput, type MemoryHeadRequest } from "./head";
import { readEpisodicSource, sourceIdCandidates, type EpisodicSourceRecord } from "../evidence/episodic-sources";

import { renderDreamingEvidence } from "../evidence/evidence";
import { countTokens } from "../../recall/text/tokenizer";
import { derivedScopeSql, evidenceScopeSql } from "../../recall/scope/tables";

const hash = (text: string): string => createHash("sha256").update(text).digest("hex");
const generatedMarker = /^<!-- (?:signet-generated-memory\b[^>]*|generated \d{4}-\d{2}-\d{2}[^>]*) -->\s*/;
const revisionMarker = /^<!-- signet-generated-memory agent=([a-z0-9-]+) revision=(\d+);/;
type Head = { revision: number; content: string; content_hash: string; revision_id: string | null; is_current: number };

export function renderMemoryHeadBody(entries: MemoryHeadCommitInput["entries"]): string {
	return entries.map((entry) => `- ${entry.text.trim()}`).join("\n");
}

export function memoryHeadInputError(input: MemoryHeadCommitInput): {
	readonly code: "INVALID_HEAD";
	readonly error: string;
	readonly tokens?: number;
	readonly maxTokens?: number;
} | null {
	if (
		input.entries.length > 200 ||
		Buffer.byteLength(JSON.stringify(input)) > 262144 ||
		input.entries.some((entry) => entry.support.length > 8)
	)
		return { code: "INVALID_HEAD", error: "head input exceeds its bounded budget" };
	const tokens = countTokens(renderMemoryHeadBody(input.entries));
	if (tokens <= MEMORY_HEAD_MAX_TOKENS) return null;
	return {
		code: "INVALID_HEAD",
		error: `head is ${tokens} tokens; it must be at most ${MEMORY_HEAD_MAX_TOKENS}. Shorten or drop entries and resubmit.`,
		tokens,
		maxTokens: MEMORY_HEAD_MAX_TOKENS,
	};
}

function currentSource(
	db: WriteDb,
	partition: DreamingPartition,
	from: string,
	callerScope?: ReadScope,
): EpisodicSourceRecord | null {
	const scope = callerScope ?? dreamingReadScope(db, partition.agentId, partition.compartmentId);
	const source = readEpisodicSource(db, { agentId: partition.agentId, from, readScope: scope });
	if (source?.completed !== true) return null;
	if (
		source.kind === "memory" &&
		!db
			.prepare(
				"SELECT 1 FROM memories WHERE id=? AND agent_id=? AND is_deleted=0 AND superseded_by IS NULL AND stale_at IS NULL AND visibility!='archived'",
			)
			.get(source.id, partition.agentId)
	)
		return null;
	return source;
}

function currentHead(db: WriteDb, partition: DreamingPartition): Head | undefined {
	const head =
		partition.compartmentId === null
			? prepareTypedStatement<Head>(
					db,
					"SELECT revision, content, content_hash, revision_id, is_current FROM memory_md_heads WHERE agent_id=?",
				).get(partition.agentId)
			: prepareTypedStatement<Head>(
					db,
					"SELECT revision, content, content_hash, id AS revision_id, is_current FROM memory_head_revisions WHERE agent_id=? AND compartment_id IS ? ORDER BY revision DESC LIMIT 1",
				).get(partition.agentId, partition.compartmentId);
	if (
		head?.revision_id &&
		db
			.prepare(
				"SELECT 1 FROM memory_head_revision_entries WHERE agent_id=? AND revision_id=? AND compartment_id IS NOT ? LIMIT 1",
			)
			.get(partition.agentId, head.revision_id, partition.compartmentId)
	)
		return { ...head, is_current: 0 };
	return head ?? undefined;
}

function knownProjection(db: WriteDb, content: string): boolean {
	const digest = hash(content.trim().replace(generatedMarker, "").trim());
	const marker = revisionMarker.exec(content.trim());
	if (marker) {
		const revision = prepareTypedStatement<{ content: string; content_hash: string }>(
			db,
			"SELECT content, content_hash FROM memory_head_revisions WHERE agent_id=? AND revision=? AND compartment_id IS NULL LIMIT 1",
		).get(marker[1], Number(marker[2]));
		return (
			revision != null && (revision.content_hash === digest || hash(redactCredentials(revision.content)) === digest)
		);
	}
	return (
		Boolean(
			db
				.prepare("SELECT 1 FROM memory_head_revisions WHERE content_hash=? AND compartment_id IS NULL LIMIT 1")
				.get(digest),
		) || Boolean(db.prepare("SELECT 1 FROM memory_md_heads WHERE content_hash=? LIMIT 1").get(digest))
	);
}
function isGenerated(db: WriteDb, content: string): boolean {
	if (knownProjection(db, content)) return true;
	const marker = revisionMarker.exec(content.trim());
	if (
		marker &&
		db
			.prepare("SELECT 1 FROM memory_head_revisions WHERE agent_id=? AND revision=? AND compartment_id IS NULL LIMIT 1")
			.get(marker[1], Number(marker[2]))
	)
		return false;
	return generatedMarker.test(content.trim());
}
function writeProjection(db: WriteDb, root: string, { agentId, revision, content }: HeadPublicationPlan): void {
	const target = agentId === "default" ? join(root, "MEMORY.md") : join(root, "agents", agentId, "MEMORY.md");
	let existing = "";
	if (existsSync(target)) {
		if (statSync(target).size > 262144)
			throw new Error("Existing MEMORY.md exceeds projection inspection budget; file preserved");
		existing = readFileSync(target, "utf8");
		if (!isGenerated(db, existing))
			throw new Error("User-authored MEMORY.md preserved; remove or move it to allow generated projection");
	}
	const projection = `<!-- signet-generated-memory agent=${agentId} revision=${revision}; inspect only, use Signet for current context -->\n\n${redactCredentials(content)}\n`;
	if ((content || existing) && existing !== projection) {
		mkdirSync(dirname(target), { recursive: true });
		const temporary = `${target}.head-${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, projection, { encoding: "utf8", flag: "wx" });
			renameSync(temporary, target);
		} finally {
			rmSync(temporary, { force: true });
		}
	}
}

export function headTarget(agentId: string, compartmentId: number | null = null) {
	return { agentId: requireMemoryHeadAgentId(agentId), compartmentId, project: null, sessionKey: null };
}

export function headReader(agentId: string, now: string) {
	return {
		principal: { kind: "local" } as const,
		requestedReach: { kind: "own", agentId } as const,
		projects: null,
		now,
	};
}

export function nativeHeadCommitCommand(db: WriteDb, input: MemoryHeadCommitInput, requestId: string, now: string) {
	const agentId = requireMemoryHeadAgentId(input.agentId);
	const partition = dreamingPassPartition(db, input.passId, agentId);
	return {
		op: "head.commit",
		payload: {
			requestId,
			now,
			deadlineMs: 5000,
			actor: { kind: "principal", principal: { kind: "local" } },
			target: { kind: "agent", scope: headTarget(agentId, partition.compartmentId) },
			input: { input: nativeHeadInput(input) },
		},
	} as const;
}

export function publishMemoryHead(db: WriteDb, handle: CoreHandle, root: string, agentId: string, revision?: number) {
	const now = new Date().toISOString();
	const target = headTarget(agentId);
	const reader = headReader(agentId, now);
	const plan = domainCall(handle, "head.publicationPlan", { reader, target, input: { revision: revision ?? null } });
	if (plan === null) {
		const head = domainCall(handle, "head.read", { reader, target, input: {} });
		return { ok: true, publication: head.status === "current" ? "completed" : "stale" };
	}
	try {
		writeProjection(db, root, plan);
		domainCall(handle, "head.ackPublication", {
			requestId: randomUUID(),
			now,
			deadlineMs: 5000,
			actor: { kind: "principal", principal: reader.principal },
			target: { kind: "agent", scope: target },
			input: { revision: plan.revision, contentHash: plan.hash },
		});
		return { ok: true, publication: "completed" };
	} catch (error) {
		return {
			ok: false,
			publication: "pending",
			publicationError: error instanceof Error ? error.message : String(error),
		};
	}
}

const headEntryColumns = { memory: null, session: null, source: null } as const;

function readableHeadBody(
	db: WriteDb,
	agentId: string,
	revision: number,
	scope: ReadScope,
	dependencies?: Set<string>,
): string {
	const entry = derivedScopeSql("h", scope, headEntryColumns);
	const copy = derivedScopeSql("e", scope, headEntryColumns);
	const restricted = scope.compartments !== "all";
	const evidence: Evidence = new Map();
	const content = db
		.prepare(
			`SELECT h.canonical_text AS text, h.entry_id, e.provenance_json AS support
			 FROM memory_head_revision_entries e
			 JOIN memory_head_entries h ON h.agent_id = e.agent_id AND h.entry_id = e.entry_id
			 WHERE e.agent_id = ? AND ${restricted ? "e.revision = h.last_revision" : "e.revision = ?"} AND e.operation IN ('add','update','retain') AND h.status='active'${entry.sql}${copy.sql}
			 ORDER BY ${restricted ? "h.first_revision, e.ordinal, h.entry_id" : "e.ordinal"}`,
		)
		.all<Record<string, unknown>>(agentId, ...(restricted ? [] : [revision]), ...entry.args, ...copy.args)
		.flatMap((row) => {
			if (typeof row.text !== "string" || typeof row.entry_id !== "string") return [];
			if (restricted) {
				const rawSupport = row.support;
				const support: unknown = typeof rawSupport === "string" ? attempt(() => JSON.parse(rawSupport)) : null;
				if (!Array.isArray(support) || support.length === 0) return [];
				for (const item of support) {
					if (!isRecord(item)) continue;
					const reference =
						typeof item.source_ref === "string"
							? item.source_ref
							: typeof item.sourceRef === "string"
								? item.sourceRef
								: "";
					const separator = reference.indexOf(":");
					const kind = reference.slice(0, separator);
					if (!["memory", "artifact", "transcript", "summary"].includes(kind)) continue;
					for (const id of sourceIdCandidates(reference.slice(separator + 1)))
						dependencies?.add(JSON.stringify([kind, id, null]));
				}
				const entryId = row.entry_id;
				if (
					!support.every(
						(item: unknown) =>
							typeof item === "object" &&
							item !== null &&
							!Array.isArray(item) &&
							supportError(
								db,
								{ agentId, compartmentId: null },
								entryId,
								Object.fromEntries(Object.entries(item)),
								evidence,
								scope,
							) === null,
					)
				)
					return [];
			}
			return [`- ${row.text.trim()}`];
		})
		.join("\n");
	return content;
}

function authoredHeadReadable(db: WriteDb, agentId: string, scope: ReadScope): boolean {
	if (scope.projects !== null) return false;
	const labels = db
		.prepare(
			"SELECT classification_id FROM classification_assignments WHERE target_kind = 'agent' AND target_id = ? AND agent_id = ? ORDER BY classification_id",
		)
		.all<Record<string, unknown>>(agentId, agentId)
		.flatMap((row) => (typeof row.classification_id === "string" ? [row.classification_id] : []));
	const existing =
		labels.length === 0 ? null : db.prepare("SELECT id FROM compartments WHERE key = ?").get(labels.join(","));
	const label = labels.length === 0 ? null : typeof existing?.id === "number" ? existing.id : 0;
	const readable = evidenceScopeSql("authored", scope, headEntryColumns);
	return Boolean(
		db
			.prepare(
				`SELECT 1 AS readable FROM (SELECT ? AS agent_id, ? AS compartment_id) authored WHERE 1 = 1${readable.sql}`,
			)
			.get(agentId, label, ...readable.args),
	);
}

export function withContentPassWrites<T>(db: WriteDb, passId: string | undefined, write: () => T): T {
	if (passId === undefined) return write();
	const partition = dreamingPassPartition(db, passId);
	const pass = prepareTypedStatement<{ mode: string; head_base_revision: number | null }>(
		db,
		"SELECT mode, head_base_revision FROM dreaming_passes WHERE id=?",
	).get(passId);
	const before = currentHead(db, partition)?.revision ?? 0;
	const result = write();
	const after = currentHead(db, partition)?.revision ?? 0;
	if (pass?.mode === "incremental-content" && pass.head_base_revision === before)
		db.prepare("UPDATE dreaming_passes SET head_base_revision=? WHERE id=?").run(after, passId);
	return result;
}

export function requireMemoryHeadAgentId(agentId: unknown): string {
	if (typeof agentId !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(agentId))
		throw new Error("Invalid memory head agentId");
	return agentId;
}

export function executeMemoryHead(
	db: WriteDb,
	_root: string,
	request: Extract<MemoryHeadRequest, { action: "inspect" }>,
	dependencies?: Set<string>,
): Record<string, unknown> {
	const agentId = requireMemoryHeadAgentId(request.agentId);
	const restrictedInspect = requireReadScope(request.readScope).compartments !== "all";
	const head = prepareTypedStatement<Head>(
		db,
		"SELECT revision, content, content_hash, revision_id, is_current FROM memory_md_heads WHERE agent_id=?",
	).get(agentId);
	if (Buffer.byteLength(request.content) > 262144) throw new Error("Memory file exceeds inspection budget");
	const generated =
		!request.content.trim() ||
		(restrictedInspect && generatedMarker.test(request.content.trim())) ||
		isGenerated(db, request.content);
	const scope = request.readScope;
	if (!generated)
		return {
			generated,
			status: "authored",
			content: authoredHeadReadable(db, agentId, scope) ? request.content : null,
		};
	if (scope.compartments !== "all" && head && head.revision > 0) {
		const content = readableHeadBody(db, agentId, head.revision, scope, dependencies);
		return scope.projects === null && !content && head.content
			? { generated, status: "stale", content: null }
			: { generated, status: "current", content };
	}
	if (head?.is_current !== 1) return { generated, status: "stale", content: null };
	return {
		generated,
		status: "current",
		content: readableHeadBody(db, agentId, head.revision, scope, dependencies),
	};
}

type Evidence = Map<string, { readonly source: EpisodicSourceRecord; readonly rendered: string } | null>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function supportError(
	db: WriteDb,
	partition: DreamingPartition,
	entryId: string,
	support: Record<string, unknown>,
	evidence: Evidence,
	readScope?: ReadScope,
): { code: string; error: string } | null {
	const sourceRef =
		typeof support.source_ref === "string"
			? support.source_ref
			: typeof support.sourceRef === "string"
				? support.sourceRef
				: "";
	const quote = typeof support.quote === "string" ? support.quote.trim() : "";
	if (!quote || sourceRef.startsWith("attention:") || !/^(memory|artifact|transcript|summary):.+$/.test(sourceRef))
		return { code: "INVALID_PROVENANCE", error: `entry ${entryId} requires scoped exact evidence` };
	let rendered = evidence.get(sourceRef);
	if (rendered === undefined) {
		const source = currentSource(db, partition, sourceRef, readScope);
		rendered = source === null ? null : { source, rendered: renderDreamingEvidence(source) };
		evidence.set(sourceRef, rendered);
	}
	if (rendered === null || !rendered.rendered.includes(quote))
		return { code: "INVALID_PROVENANCE", error: `entry ${entryId} quote is not exact scoped evidence` };
	return null;
}
