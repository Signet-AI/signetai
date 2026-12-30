import { randomUUID } from "node:crypto";
import {
	assertDreamingAgent,
	assertDreamingAttentionSubject,
	assertDreamingMutationLabel,
	dreamingPassPartition,
	type DreamingPartition,
} from "@signet/core-binding";
import { dreamingReadScope } from "../../recall/scope/read-scope";
import { SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES } from "@signet/core";
import { SYSTEM_AUTHOR } from "../../auth/audit-owner";
import { runWriteTxAsync, type DbAccessor, type ReadDb, type WriteDb } from "../../db/owner/accessor";
import { readEpisodicSource } from "../evidence/episodic-sources";
import { withContentPassWrites } from "../head/owner";
import {
	applyOntologyOperationBatchInTx,
	assertOntologyOperationPartitionInTx,
	createOntologyProposalsInTx,
	ontologyProposalVisibilityInDb,
	type GraphWriteCaps,
	type OntologyOperationInput,
} from "../../ontology/proposals/proposals";
import { readScopeSql, type ReadScope } from "../../recall/scope/read-scope";
import { retiresDbOwner } from "../../db/owner/errors";
import { runDbOwnerDomainOperation } from "../../db/owner/runtime";
import { DbOwnerCancelledError, type DbOwnerJobHandle, type DbOwnerSubmitOptions } from "../../db/owner/client";
import { findUnresolvedRelativeTime, findUntimedIsoDate } from "../passes/claim-relative-time";
import {
	type DreamingAttention,
	dreamingAttentionReceiptInDb,
	dreamingAttentionVisibleInDb,
	enqueueDreamingAttentionInTx,
	getDreamingAttentionById,
	getDreamingAttentionByIdInDb,
} from "../passes/attention";
import { createDreamingAgentEvidence, type DreamingAgentEvidence } from "../evidence/evidence";
import {
	DREAMING_HYGIENE_ARCHIVE_OPERATIONS,
	DREAMING_OPERATION_IDS,
	DREAMING_STRUCTURAL_OPERATIONS,
} from "./contract";

export interface DreamingOperationRequest {
	readonly operation: string;
	readonly payload: Readonly<Record<string, unknown>>;
	readonly reason?: string;
	readonly evidence?: readonly unknown[];
	readonly provenance?: string;
	readonly confidence?: number;
	readonly risk?: string | null;
}

export interface DreamingOperationItem {
	readonly index: number;
	readonly ok: boolean;
	readonly proposal?: unknown;
	readonly result?: unknown;
	readonly error?: string;
	readonly retryable?: boolean;
}

export interface ApplyDreamingOperationsResult {
	readonly ok: boolean;
	readonly items: readonly DreamingOperationItem[];
	readonly error?: string;
	readonly retryFrom?: number;
	readonly retryable?: boolean;
	readonly outcomeUnknown?: readonly number[];
}

export interface ApplyDreamingOperationsParams {
	readonly readScope?: ReadScope;
	readonly accessor: DbAccessor;
	readonly agentId: string;
	readonly actor: string;
	readonly operations: readonly DreamingOperationRequest[];
	readonly passId?: string;
	readonly contentPassId?: string;
	readonly writeCaps?: GraphWriteCaps;
}

export const DREAMING_MAX_OPERATIONS_PER_REQUEST = 100;
const DREAMING_STEP_BUDGET_MS = 50;
const DREAMING_STEP_DEADLINE_MS = 60_000;

const FLAG_OP = "flag";
const DECLINE_ATTENTION_OP = "decline_attention";

function citationRecord(value: unknown): {
	readonly sourceRef: string;
	readonly sourceKind: string | null;
	readonly sourceId: string | null;
	readonly sourcePath: string | null;
	readonly quote: string;
} | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const citation = value as Record<string, unknown>;
	const sourceRef = typeof citation.source_ref === "string" ? citation.source_ref.trim() : "";
	const sourceKind =
		citation.source_kind === undefined
			? null
			: typeof citation.source_kind === "string"
				? citation.source_kind.trim()
				: "";
	const sourceId =
		citation.source_id === undefined ? null : typeof citation.source_id === "string" ? citation.source_id.trim() : "";
	const sourcePath = typeof citation.source_path === "string" ? citation.source_path.trim() : null;
	const quote = typeof citation.quote === "string" ? citation.quote.trim() : "";
	const separator = sourceRef.indexOf(":");
	const hasCanonicalIdentity = separator > 0 && separator < sourceRef.length - 1;
	return sourceRef && hasCanonicalIdentity && quote && sourceKind !== "" && sourceId !== ""
		? { sourceRef, sourceKind, sourceId, sourcePath, quote }
		: null;
}
interface CitationResolution {
	readonly evidence: DreamingAgentEvidence | null;
}

function citeEvidence(
	accessor: DbAccessor,
	agentId: string,
	citation: unknown,
	readScope: ReadScope,
): CitationResolution {
	const requested = citationRecord(citation);
	if (requested === null) return { evidence: null };
	const result: {
		readonly evidence: readonly DreamingAgentEvidence[];
	} =
		// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
		accessor.withReadDb((db: ReadDb) => {
			const source = readEpisodicSource(db, { agentId, from: requested.sourceRef, readScope });
			if (source?.completed) {
				return { evidence: createDreamingAgentEvidence([source]) };
			}
			return {
				evidence: [],
			};
		}, "db:dreaming.operations.cite-evidence.read");
	return {
		evidence:
			result.evidence.find(
				(record) =>
					record.sourceRef === requested.sourceRef &&
					(requested.sourceKind === null || record.sourceKind === requested.sourceKind) &&
					(requested.sourceId === null || record.sourceId === requested.sourceId) &&
					(requested.sourcePath === null || record.sourcePath === requested.sourcePath) &&
					record.content.includes(requested.quote),
			) ?? null,
	};
}

type DreamingOperationProvenance = {
	readonly evidence: readonly unknown[];
	readonly sourceKind: string;
	readonly sourceId: string;
	readonly sourcePath: string | null;
	readonly sourceRoot: string;
};

export type ValidatedDreamingOperation = {
	readonly index: number;
	readonly input: OntologyOperationInput | null;
	readonly attentionId: string | null;
	readonly decline?: boolean;
	readonly reviewOnly?: boolean;
	readonly retryError?: string;
	readonly writeId?: string;
	readonly awaitingFlag?: { readonly flagIndex: number; readonly payload: Readonly<Record<string, unknown>> };
};

function semanticDuplicateIds(
	accessor: DbAccessor,
	agentId: string,
	canonicalName: string,
	readScope: ReadScope,
	groups: DuplicateGroups,
): ReadonlySet<string> {
	const key = `${agentId}\n${canonicalName}`;
	const cached = groups.get(key);
	if (cached !== undefined) return cached;
	const scope = readScopeSql("", readScope, { visibility: null });
	const placeholders = SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES.map(() => "?").join(", ");
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
	const ids: ReadonlySet<string> = accessor.withReadDb((db: ReadDb) => {
		const rows = db
			.prepare(
				`SELECT id FROM entities
				 WHERE agent_id = ? AND COALESCE(status, 'active') = 'active'
				   AND canonical_name = ?
				   AND COALESCE(pinned, 0) = 0
				   AND NOT (entity_type IN (${placeholders}) OR (entity_type = 'source' AND source_root IS NOT NULL)) ${scope.sql} ORDER BY id`,
			)
			.all(agentId, canonicalName, ...SOURCE_NATIVE_TOPOLOGY_ENTITY_TYPES, ...scope.args) as Array<{ id: string }>;
		return new Set(rows.map((row) => row.id));
	}, "db:dreaming.operations.duplicate-group.read");
	groups.set(key, ids);
	return ids;
}

type DuplicateGroups = Map<string, ReadonlySet<string>>;

function asStringRecord(value: unknown): Readonly<Record<string, string>> | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const record: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "string") record[key] = entry;
	}
	return Object.keys(record).length > 0 ? record : undefined;
}
function mintFlagInTx(
	db: WriteDb,
	params: ApplyDreamingOperationsParams,
	index: number,
	writeId: string | undefined,
): string {
	const operation = params.operations[index];
	const subjectRef = operation === undefined ? null : stringField(operation.payload, "subjectRef");
	if (operation === undefined || subjectRef === null) throw new Error("flag requires payload.subjectRef");
	const partition = operationPartitionInDb(db, params.agentId, params.passId);
	preflightOperationInTx(db, params, partition, operation);
	return enqueueDreamingAttentionInTx(db, {
		agentId: params.agentId,
		kind: "hygiene",
		compartmentId: partition.compartmentId,
		passId: params.passId,
		subjectRef,
		details: asStringRecord(operation.payload.details),
		priority: typeof operation.payload.priority === "number" ? operation.payload.priority : undefined,
		writeId,
	});
}

function resolveAwaitingFlagInTx(
	db: WriteDb,
	params: ApplyDreamingOperationsParams,
	readScope: ReadScope,
	entry: ValidatedDreamingOperation,
	flagAttentionId: string | null,
): ValidatedDreamingOperation | DreamingOperationItem {
	const operation = params.operations[entry.index];
	if (entry.awaitingFlag === undefined || operation === undefined) return entry;
	const attention =
		flagAttentionId === null
			? null
			: getDreamingAttentionByIdInDb(db, { agentId: params.agentId, id: flagAttentionId, readScope });
	if (flagAttentionId !== null && attention === null) {
		return {
			index: entry.index,
			ok: false,
			error: "Attention already consumed by an earlier operation in this batch",
		};
	}
	const resolved =
		attention === null
			? null
			: attentionProvenanceFor(params.accessor, params.agentId, operation, attention, readScope, new Map());
	if (resolved === null) return { index: entry.index, ok: false, error: HYGIENE_PROVENANCE_ERROR };
	return {
		index: entry.index,
		input: operationInput(operation, entry.awaitingFlag.payload, resolved.provenance),
		attentionId: resolved.attentionId,
	};
}

type ReconciledWrite = DreamingOperationItem | "not_applied" | "unknown";

function reconciledItemInDb(
	db: WriteDb,
	params: ApplyDreamingOperationsParams,
	scope: DreamingOperationsScope,
	entry: ValidatedDreamingOperation,
	writeId: string,
): ReconciledWrite {
	const operation = params.operations[entry.index];
	if (operation?.operation === FLAG_OP || entry.decline === true) {
		const subjectRef = operation === undefined ? null : stringField(operation.payload, "subjectRef");
		const subject =
			entry.decline === true && entry.attentionId !== null
				? { id: entry.attentionId }
				: { kind: "hygiene" as const, subjectRef: subjectRef ?? "" };
		const receipt = dreamingAttentionReceiptInDb(db, params.agentId, writeId, subject);
		if (receipt === null) return "not_applied";
		if (!receipt.ours) return "unknown";
		return dreamingAttentionVisibleInDb(db, params.agentId, receipt.id, scope.readScope)
			? { index: entry.index, ok: true, result: { attentionId: receipt.id } }
			: "unknown";
	}
	const proposal = ontologyProposalVisibilityInDb(db, writeId, params.agentId, scope.readScope);
	if (proposal === "hidden") return "unknown";
	if (proposal !== null) {
		return {
			index: entry.index,
			ok: true,
			proposal,
			result: proposal.status === "pending" ? { reviewRequired: true } : proposal.result,
		};
	}
	if (entry.reviewOnly !== true || entry.input === null) return "not_applied";
	const existingId = existingReviewProposalId(db, {
		agentId: params.agentId,
		passId: params.passId,
		operation: entry.input.operation,
		payload: entry.input.payload,
		evidence: entry.input.evidence ?? [],
		anyCompartment: true,
	});
	if (existingId === null) return "not_applied";
	if (ontologyProposalVisibilityInDb(db, existingId, params.agentId, scope.readScope) === "hidden") return "unknown";
	return { index: entry.index, ok: true, result: { reviewRequired: true, deduped: true, proposalId: existingId } };
}

function operationInput(
	operation: DreamingOperationRequest,
	payload: Readonly<Record<string, unknown>>,
	provenance: DreamingOperationProvenance,
): OntologyOperationInput {
	return {
		operation: operation.operation,
		payload,
		reason: operation.reason,
		evidence: provenance.evidence,
		confidence: operation.confidence,
		risk: operation.risk ?? null,
		sourceKind: provenance.sourceKind,
		sourceId: provenance.sourceId,
		sourcePath: provenance.sourcePath,
		sourceRoot: provenance.sourceRoot,
	};
}
function attentionProvenance(
	accessor: DbAccessor,
	agentId: string,
	operation: DreamingOperationRequest,
	readScope: ReadScope,
	groups: DuplicateGroups,
): { readonly provenance: DreamingOperationProvenance; readonly attentionId: string } | null {
	const reference = operation.provenance?.trim();
	if (!reference?.startsWith("attention:") || /^attention:\$\d+$/.test(reference)) return null;
	if (!DREAMING_HYGIENE_ARCHIVE_OPERATIONS.has(operation.operation)) return null;
	const attentionId = reference.slice("attention:".length);
	const attention = attentionId ? getDreamingAttentionById(accessor, { agentId, id: attentionId, readScope }) : null;
	return attention === null ? null : attentionProvenanceFor(accessor, agentId, operation, attention, readScope, groups);
}

function attentionProvenanceFor(
	accessor: DbAccessor,
	agentId: string,
	operation: DreamingOperationRequest,
	attention: DreamingAttention,
	readScope: ReadScope,
	groups: DuplicateGroups,
): { readonly provenance: DreamingOperationProvenance; readonly attentionId: string } | null {
	const reference = operation.provenance?.trim() ?? "";
	if (!attentionAuthorizesArchive(attention, operation)) return null;
	if (!hasExpectedAttentionTarget(accessor, agentId, operation, attention, readScope, groups)) return null;
	return {
		provenance: {
			evidence: [
				{
					source_ref: reference,
					source_kind: "attention",
					source_id: attention.id,
					source_root: "dreaming_attention",
					subject_ref: attention.subjectRef,
					details: attention.details,
				},
			],
			sourceKind: "attention",
			sourceId: attention.id,
			sourcePath: attention.subjectRef,
			sourceRoot: "dreaming_attention",
		},
		attentionId: attention.id,
	};
}
function attentionAuthorizesArchive(attention: DreamingAttention, operation: DreamingOperationRequest): boolean {
	return (
		attention.kind === "hygiene" ||
		(attention.kind === "contested_claim" && operation.operation === "archive_claim_value")
	);
}
const HYGIENE_PROVENANCE_ERROR =
	"Hygiene archives require attention provenance (attention:$<index> or attention:<uuid>)";

function hygieneProvenanceError(
	accessor: DbAccessor,
	agentId: string,
	operation: DreamingOperationRequest,
	readScope: ReadScope,
	groups: DuplicateGroups,
): string {
	const reference = operation.provenance?.trim() ?? "";
	if (!reference.startsWith("attention:") || /^attention:\$\d+$/.test(reference)) return HYGIENE_PROVENANCE_ERROR;
	const id = reference.slice("attention:".length);
	const attention = id ? getDreamingAttentionById(accessor, { agentId, id, readScope }) : null;
	if (attention === null || !attentionAuthorizesArchive(attention, operation)) {
		return `${HYGIENE_PROVENANCE_ERROR}: ${id} is not a pending hygiene attention in this agent (already resolved, or the id is mistyped); copy a pending id from attention_list`;
	}
	const mismatch = attentionTargetMismatch(accessor, agentId, operation, attention, readScope, groups);
	return mismatch === null ? HYGIENE_PROVENANCE_ERROR : `${HYGIENE_PROVENANCE_ERROR}: ${mismatch}`;
}
function pinnedBySubjectRef(subjectRef: string, prefix: string): string | null {
	if (!subjectRef.startsWith(prefix)) return null;
	const id = subjectRef.slice(prefix.length);
	return id.length > 0 ? id : null;
}
function hasExpectedAttentionTarget(
	accessor: DbAccessor,
	agentId: string,
	operation: DreamingOperationRequest,
	attention: DreamingAttention,
	readScope: ReadScope,
	groups: DuplicateGroups,
): boolean {
	return attentionTargetMismatch(accessor, agentId, operation, attention, readScope, groups) === null;
}

function attentionTargetMismatch(
	accessor: DbAccessor,
	agentId: string,
	operation: DreamingOperationRequest,
	attention: DreamingAttention,
	readScope: ReadScope,
	groups: DuplicateGroups,
): string | null {
	const payload = operation.payload;
	if (operation.operation === "archive_entity") {
		return pinnedTargetMismatch(payload, attention, "entity:", "entityId");
	}
	if (operation.operation === "archive_aspect") {
		return pinnedTargetMismatch(payload, attention, "aspect:", "aspectId");
	}
	if (operation.operation === "archive_claim_value") {
		return pinnedTargetMismatch(payload, attention, "attribute:", "attributeId");
	}
	if (operation.operation === "archive_link") {
		return pinnedTargetMismatch(payload, attention, "link:", "linkId");
	}
	if (operation.operation === "merge_entities") {
		const targets = Array.isArray(payload.targets)
			? payload.targets.filter((value): value is string => typeof value === "string")
			: [];
		const survivor = typeof payload.survivor === "string" ? payload.survivor : "";
		const canonicalName =
			attention.details.canonicalName ?? pinnedBySubjectRef(attention.subjectRef, "duplicate:") ?? "";
		if (canonicalName.length === 0 || attention.subjectRef !== `duplicate:${canonicalName}`) {
			return `attention ${attention.id} flags ${attention.subjectRef}, not a duplicate group`;
		}
		const groupIds = semanticDuplicateIds(accessor, agentId, canonicalName, readScope, groups);
		if (groupIds.size <= 1) {
			return `no duplicate group named "${canonicalName}" remains; decline_attention if the flag no longer applies`;
		}
		const outside = targets.filter((id) => !groupIds.has(id));
		if (outside.length > 0) {
			return `targets ${outside.join(", ")} are not in the "${canonicalName}" duplicate group (${[...groupIds].join(", ")}); merge only that group, or decline_attention if the flag is wrong`;
		}
		if (
			!groupIds.has(survivor) ||
			targets.length < 2 ||
			!targets.includes(survivor) ||
			!targets.some((id) => id !== survivor)
		) {
			return "targets must list the survivor and at least one other member of the duplicate group";
		}
		return null;
	}
	if (operation.operation === "merge_aspects") {
		const sources = Array.isArray(payload.sources)
			? payload.sources.filter((value): value is string => typeof value === "string")
			: [];
		const pinnedAspect = pinnedBySubjectRef(attention.subjectRef, "aspect:");
		if (pinnedAspect === null) return `attention ${attention.id} flags ${attention.subjectRef}, not an aspect`;
		if (attention.details.aspectId !== undefined && attention.details.aspectId !== pinnedAspect) {
			return `attention ${attention.id} details disagree with its subjectRef`;
		}
		if (typeof payload.target !== "string" || !sources.includes(pinnedAspect)) {
			return `payload.sources must include the flagged aspect ${pinnedAspect} and payload.target must name the surviving aspect`;
		}
		return null;
	}
	return `${operation.operation} cannot resolve a hygiene attention`;
}
function sameBatchFlagIndex(
	accessor: DbAccessor,
	agentId: string,
	operations: readonly DreamingOperationRequest[],
	operationIndex: number,
	operation: DreamingOperationRequest,
	readScope: ReadScope,
	groups: DuplicateGroups,
): number | null {
	const reference = operation.provenance?.trim();
	const sameBatch = reference?.match(/^attention:\$(\d+)$/);
	if (sameBatch === undefined || sameBatch === null) return null;
	const indexText = sameBatch[1];
	if (indexText === undefined) return null;
	const referencedIndex = Number.parseInt(indexText, 10);
	if (referencedIndex < 0 || referencedIndex >= operations.length) return null;
	const referenced = operations[referencedIndex];
	if (referencedIndex < operationIndex && referenced?.operation === FLAG_OP) {
		const subjectRef = stringField(referenced.payload, "subjectRef");
		if (subjectRef === null) return null;
		const attention: DreamingAttention = {
			id: `preflight:${referencedIndex}`,
			kind: "hygiene",
			subjectRef,
			details: asStringRecord(referenced.payload.details) ?? {},
			priority: 0,
			createdAt: "",
		};
		return hasExpectedAttentionTarget(accessor, agentId, operation, attention, readScope, groups)
			? referencedIndex
			: null;
	}
	for (let index = operationIndex - 1; index >= 0; index -= 1) {
		const candidate = operations[index];
		if (candidate?.operation !== FLAG_OP) continue;
		const subjectRef = stringField(candidate.payload, "subjectRef");
		if (subjectRef === null) continue;
		const attention: DreamingAttention = {
			id: `continuation:${index}`,
			kind: "hygiene",
			subjectRef,
			details: asStringRecord(candidate.payload.details) ?? {},
			priority: 0,
			createdAt: "",
		};
		if (hasExpectedAttentionTarget(accessor, agentId, operation, attention, readScope, groups)) return index;
	}
	return null;
}
function pinnedTargetMismatch(
	payload: Readonly<Record<string, unknown>>,
	attention: DreamingAttention,
	prefix: string,
	detailKey: keyof DreamingAttention["details"],
): string | null {
	const pinned = pinnedBySubjectRef(attention.subjectRef, prefix);
	if (pinned === null) {
		return `attention ${attention.id} flags ${attention.subjectRef}, not ${prefix.slice(0, -1)}; cite an attention for this target`;
	}
	const target = typeof payload.target === "string" ? payload.target : null;
	if (target !== pinned) return `payload.target must be ${pinned}, the ${prefix.slice(0, -1)} this attention flags`;
	const detail = attention.details[detailKey];
	return detail === undefined || detail === target
		? null
		: `attention ${attention.id} details disagree with its subjectRef`;
}

function isStructuralWithoutCitation(operation: DreamingOperationRequest): boolean {
	return (
		DREAMING_STRUCTURAL_OPERATIONS.has(operation.operation) &&
		!(operation.provenance?.trim().startsWith("attention:") ?? false) &&
		(operation.evidence ?? []).length === 0
	);
}

function structuralProvenanceError(index: number, operation: DreamingOperationRequest): string | null {
	return operation.reason?.trim()
		? null
		: `Operation ${index} (${operation.operation}) restructures aspects without evidence, so it requires a reason naming why the aspects belong together or what the new name covers.`;
}

function structuralProvenance(passId: string | undefined): DreamingOperationProvenance {
	return {
		evidence: [],
		sourceKind: "dreaming_pass",
		sourceId: passId ?? "dreaming",
		sourcePath: null,
		sourceRoot: "dreaming",
	};
}

function provenanceForEvidence(
	accessor: DbAccessor,
	agentId: string,
	operation: DreamingOperationRequest,
	readScope: ReadScope,
): {
	readonly provenance: DreamingOperationProvenance | null;
	readonly scopeMismatch: string | null;
	readonly unmatched?: string;
} {
	const citations = operation.evidence ?? [];
	if (citations.length === 0) return { provenance: null, scopeMismatch: null };
	const matched: DreamingAgentEvidence[] = [];
	for (const citation of citations) {
		const resolution = citeEvidence(accessor, agentId, citation, readScope);
		if (resolution.evidence === null) {
			const cited = citationRecord(citation);
			if (cited === null) return { provenance: null, scopeMismatch: null };
			const quote = cited.quote.length > 120 ? `${cited.quote.slice(0, 120)}…` : cited.quote;
			return { provenance: null, scopeMismatch: null, unmatched: `${cited.sourceRef}: "${quote}"` };
		}
		matched.push(resolution.evidence);
	}
	const provenance = matched.find((source) => source.sourceEntryId !== null) ?? matched[0];
	if (!provenance) return { provenance: null, scopeMismatch: null };
	return {
		provenance: {
			evidence: citations,
			sourceKind: provenance.sourceKind,
			sourceId: provenance.sourceEntryId ?? provenance.sourceId,
			sourcePath: provenance.sourcePath,
			sourceRoot: "dreaming",
		},
		scopeMismatch: null,
	};
}

function lookupString(db: ReadDb, sql: string, ...params: unknown[]): string | null {
	const row = db.prepare(sql).get(...params) as { value: string | null } | undefined;
	return row?.value ?? null;
}

function lookupScopedString(
	db: ReadDb,
	agentId: string,
	compartmentId: number | null,
	sql: string,
	...params: unknown[]
): string | null {
	const scope = readScopeSql("", dreamingReadScope(db, agentId, compartmentId), { visibility: null });
	return lookupString(db, `${sql} ${scope.sql}`, ...params, ...scope.args);
}

function lookupEntityName(
	accessor: DbAccessor,
	agentId: string,
	entityId: string,
	compartmentId: number | null,
): string | null {
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
	return accessor.withReadDb(
		(db: ReadDb) =>
			lookupScopedString(
				db,
				agentId,
				compartmentId,
				"SELECT name AS value FROM entities WHERE id = ? AND agent_id = ? AND COALESCE(status,'active') = 'active'",
				entityId,
				agentId,
			),
		"db:dreaming.operations.entity-name.read",
	);
}

function lookupAspectName(
	accessor: DbAccessor,
	agentId: string,
	entityId: string,
	aspectId: string,
	compartmentId: number | null,
): string | null {
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
	return accessor.withReadDb(
		(db: ReadDb) =>
			lookupScopedString(
				db,
				agentId,
				compartmentId,
				"SELECT name AS value FROM entity_aspects WHERE id = ? AND entity_id = ? AND agent_id = ? AND COALESCE(status,'active') = 'active'",
				aspectId,
				entityId,
				agentId,
			),
		"db:dreaming.operations.aspect-name.read",
	);
}

function lookupAspectEntityId(
	accessor: DbAccessor,
	agentId: string,
	aspectId: string,
	compartmentId: number | null,
): string | null {
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
	return accessor.withReadDb(
		(db: ReadDb) =>
			lookupScopedString(
				db,
				agentId,
				compartmentId,
				"SELECT entity_id AS value FROM entity_aspects WHERE id = ? AND agent_id = ? AND COALESCE(status,'active') = 'active'",
				aspectId,
				agentId,
			),
		"db:dreaming.operations.aspect-entity.read",
	);
}

function lookupActiveClaimAttributeId(
	accessor: DbAccessor,
	agentId: string,
	aspectId: string,
	claimKey: string,
	compartmentId: number | null,
): string | null {
	// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
	return accessor.withReadDb(
		(db: ReadDb) =>
			lookupString(
				db,
				"SELECT id AS value FROM entity_attributes WHERE aspect_id = ? AND agent_id = ? AND claim_key = ? AND status = 'active' AND compartment_id IS ? ORDER BY created_at DESC, id ASC LIMIT 1",
				aspectId,
				agentId,
				claimKey,
				compartmentId,
			),
		"db:dreaming.operations.active-claim.read",
	);
}

function stringField(payload: Readonly<Record<string, unknown>>, key: string): string | null {
	const value = payload[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function stringArrayField(payload: Readonly<Record<string, unknown>>, key: string): string[] | null {
	const value = payload[key];
	if (!Array.isArray(value)) return null;
	const items = value
		.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
		.map((s) => s.trim());
	return items.length > 0 ? items : null;
}
type ApplicatorPayload = { readonly payload: Readonly<Record<string, unknown>> } | { readonly error: string };

function missingFields(
	payload: Readonly<Record<string, unknown>>,
	fields: readonly string[],
): ApplicatorPayload | null {
	const missing = fields.filter((field) => stringField(payload, field) === null);
	return missing.length === 0 ? null : { error: `missing ${missing.map((field) => `payload.${field}`).join(", ")}` };
}

const CLAIM_TIMING_FIELDS = [
	["reviewAfter", "review_after"],
	["occurredAt", "occurred_at"],
	["occurredUntil", "occurred_until"],
	["validFrom", "valid_from"],
	["validUntil", "valid_until"],
	["timePrecision", "time_precision"],
] as const;

function snakeTimingFields(payload: Readonly<Record<string, unknown>>): Record<string, string> {
	const timing: Record<string, string> = {};
	for (const [, key] of CLAIM_TIMING_FIELDS) {
		const value = stringField(payload, key);
		if (value !== null) timing[key] = value;
	}
	return timing;
}

function claimTimingPayload(payload: Readonly<Record<string, unknown>>): Record<string, string> {
	const timing: Record<string, string> = {};
	for (const [field, key] of CLAIM_TIMING_FIELDS) {
		const value = stringField(payload, field);
		if (value !== null) timing[key] = value;
	}
	return timing;
}

function notFound(kind: string, id: string, scope: string): ApplicatorPayload {
	return { error: `${kind} ${id} not found ${scope}; read it back with get_entity before retrying` };
}

function toApplicatorPayload(
	accessor: DbAccessor,
	agentId: string,
	operation: string,
	payload: Readonly<Record<string, unknown>>,
	compartmentId: number | null = null,
): ApplicatorPayload {
	const target = stringField(payload, "target");
	const reason = stringField(payload, "reason") ?? undefined;
	const inAgent = "in this agent";
	switch (operation) {
		case "archive_entity":
			return target === null ? { error: "missing payload.target" } : { payload: { entity_id: target, reason } };
		case "archive_aspect": {
			if (target === null) return { error: "missing payload.target" };
			const entityId = lookupAspectEntityId(accessor, agentId, target, compartmentId);
			return entityId === null
				? notFound("aspect", target, inAgent)
				: { payload: { entity_id: entityId, aspect_id: target, reason } };
		}
		case "archive_claim_value":
			return target === null ? { error: "missing payload.target" } : { payload: { attribute_id: target, reason } };
		case "archive_link":
			return target === null ? { error: "missing payload.target" } : { payload: { id: target, reason } };
		case "merge_entities": {
			const targets = stringArrayField(payload, "targets");
			const survivor = stringField(payload, "survivor");
			if (targets === null || survivor === null) return { error: "missing payload.targets or payload.survivor" };
			const sourceIds = targets.filter((id) => id !== survivor);
			return { payload: { target_entity_id: survivor, source_entity_ids: sourceIds } };
		}
		case "merge_aspects": {
			const entityId = stringField(payload, "entityId");
			const mergeTarget = stringField(payload, "target");
			const sources = stringArrayField(payload, "sources");
			if (entityId === null || mergeTarget === null || sources === null || sources.length === 0) {
				return { error: "missing payload.entityId, payload.target, or payload.sources" };
			}
			const name = lookupEntityName(accessor, agentId, entityId, compartmentId);
			return name === null
				? notFound("entity", entityId, inAgent)
				: {
						payload: {
							entity: entityId,
							target: mergeTarget,
							sources,
							new_name: stringField(payload, "newName") ?? undefined,
						},
					};
		}
		case "create_entity": {
			const missing = missingFields(payload, ["name", "type"]);
			if (missing !== null) return missing;
			return { payload: { name: stringField(payload, "name"), entity_type: stringField(payload, "type") } };
		}
		case "add_claim_value":
		case "set_claim_value":
		case "supersede_claim_value": {
			const missing = missingFields(payload, ["entityId", "aspectId", "claimKey", "value"]);
			if (missing !== null) return missing;
			const entityId = stringField(payload, "entityId") ?? "";
			const aspectId = stringField(payload, "aspectId") ?? "";
			const claimKey = stringField(payload, "claimKey") ?? "";
			const value = stringField(payload, "value") ?? "";
			const name = lookupEntityName(accessor, agentId, entityId, compartmentId);
			if (name === null) return notFound("entity", entityId, inAgent);
			const aspect = lookupAspectName(accessor, agentId, entityId, aspectId, compartmentId);
			if (aspect === null) return notFound("aspect", aspectId, `on entity ${entityId}`);
			const timing = claimTimingPayload(payload);
			if (operation !== "supersede_claim_value") {
				return { payload: { entity: entityId, aspect: aspectId, claim_key: claimKey, value, ...timing } };
			}
			const attributeId =
				stringField(payload, "attributeId") ??
				lookupActiveClaimAttributeId(accessor, agentId, aspectId, claimKey, compartmentId);
			return attributeId === null
				? { error: `no active claim ${claimKey} on aspect ${aspectId} to supersede` }
				: {
						payload: {
							entity: entityId,
							aspect: aspectId,
							claim_key: claimKey,
							attribute_id: attributeId,
							new_value: value,
							...timing,
						},
					};
		}
		case "rename_entity": {
			const missing = missingFields(payload, ["entityId", "newName"]);
			if (missing !== null) return missing;
			return { payload: { entity_id: stringField(payload, "entityId"), new_name: stringField(payload, "newName") } };
		}
		case "create_aspect": {
			const missing = missingFields(payload, ["entityId", "name"]);
			if (missing !== null) return missing;
			return { payload: { entity_id: stringField(payload, "entityId"), name: stringField(payload, "name") } };
		}
		case "rename_aspect": {
			const missing = missingFields(payload, ["entityId", "aspectId", "newName"]);
			if (missing !== null) return missing;
			return {
				payload: {
					entity_id: stringField(payload, "entityId"),
					aspect_id: stringField(payload, "aspectId"),
					new_name: stringField(payload, "newName"),
				},
			};
		}
		case "create_link": {
			const missing = missingFields(payload, ["fromEntityId", "toEntityId", "linkType"]);
			if (missing !== null) return missing;
			return {
				payload: {
					source_entity_id: stringField(payload, "fromEntityId"),
					target_entity_id: stringField(payload, "toEntityId"),
					link_type: stringField(payload, "linkType"),
					reason,
				},
			};
		}
		case "update_link": {
			const linkId = stringField(payload, "linkId");
			const linkType = stringField(payload, "linkType") ?? undefined;
			return linkId === null
				? { error: "missing payload.linkId" }
				: { payload: { id: linkId, link_type: linkType, reason } };
		}
		case "create_policy": {
			const missing = missingFields(payload, ["entityId", "name", "definition"]);
			if (missing !== null) return missing;
			return {
				payload: {
					entity_id: stringField(payload, "entityId"),
					kind: stringField(payload, "name"),
					content: stringField(payload, "definition"),
				},
			};
		}
		case "create_action_type":
		case "create_interface": {
			const name = stringField(payload, "name");
			return name === null ? { error: "missing payload.name" } : { payload: { name } };
		}
		default:
			return { payload };
	}
}
const EVIDENCE_ERROR = "Every operation must cite an exact quote from scoped episodic evidence";

function evidenceError(index: number, unmatched: string | undefined): string {
	if (unmatched === undefined) return EVIDENCE_ERROR;
	return `${EVIDENCE_ERROR}: operation ${index} quotes text not found verbatim in ${unmatched}; copy the source exactly, typos included`;
}

const CLAIM_VALUE_OPERATIONS: ReadonlySet<string> = new Set([
	"add_claim_value",
	"set_claim_value",
	"supersede_claim_value",
]);

function relativeTimeError(index: number, operation: string, phrase: string): string {
	return `Operation ${index} (${operation}) value contains the relative time "${phrase}", which is wrong once the conversation is over. Resolve it against the source's capturedAt, write the absolute date in the value, and set occurredAt (events) or validFrom (states) with timePrecision.`;
}

function untimedDateError(index: number, operation: string, date: string): string {
	return `Operation ${index} (${operation}) value names the date ${date} but sets no claim time, so date-filtered recall cannot find it. Set occurredAt for an event or validFrom for a state (validUntil for an end date), with timePrecision approximate when the source is vague ("shortly before ${date}").`;
}

function unresolvedTarget(index: number, operation: string, detail: string): string {
	return `Could not resolve operation ${index} target (${operation}): ${detail}`;
}

function validateRequestBeforeWrites(
	params: ApplyDreamingOperationsParams,
	readScope: ReadScope,
	compartmentId: number | null,
	from: number,
): { readonly error: string | null; readonly next: number } {
	const startedAt = performance.now();
	const groups: DuplicateGroups = new Map();
	for (let index = from; index < params.operations.length; index += 1) {
		if (index > from && stepBudgetSpent(startedAt)) return { error: null, next: index };
		const operation = params.operations[index];
		if (operation === undefined) break;
		if (operation.operation === FLAG_OP) {
			if (stringField(operation.payload, "subjectRef") === null)
				return { error: "flag requires payload.subjectRef", next: index };
			continue;
		}
		if (operation.operation === DECLINE_ATTENTION_OP) {
			const attentionId = stringField(operation.payload, "attentionId");
			if (attentionId === null) return { error: "decline_attention requires payload.attentionId", next: index };
			// @ts-expect-error LEGACY_SYNC_DB_ACCESS: withReadDb migration site
			const pending = params.accessor.withReadDb(
				(db: ReadDb) =>
					db
						.prepare(
							`SELECT 1 FROM dreaming_attention
						 WHERE id = ? AND agent_id = ? AND resolved_at IS NULL`,
						)
						.get(attentionId, params.agentId),
				"db:dreaming.operations.pending-attention.read",
			);
			if (pending == null) return { error: "Attention record is not pending in this agent scope", next: index };
			continue;
		}

		const applicator = toApplicatorPayload(
			params.accessor,
			params.agentId,
			operation.operation,
			operation.payload,
			compartmentId,
		);
		if ("error" in applicator)
			return { error: unresolvedTarget(index, operation.operation, applicator.error), next: index };
		if (isStructuralWithoutCitation(operation)) {
			const structuralError = structuralProvenanceError(index, operation);
			if (structuralError !== null) return { error: structuralError, next: index };
			continue;
		}
		if (DREAMING_HYGIENE_ARCHIVE_OPERATIONS.has(operation.operation)) {
			const reference = operation.provenance?.trim();
			const sameBatch = reference?.match(/^attention:\$(\d+)$/);
			if (sameBatch) {
				if (
					sameBatchFlagIndex(
						params.accessor,
						params.agentId,
						params.operations,
						index,
						operation,
						readScope,
						groups,
					) === null
				) {
					return { error: HYGIENE_PROVENANCE_ERROR, next: index };
				}
				continue;
			}
			if (attentionProvenance(params.accessor, params.agentId, operation, readScope, groups) === null) {
				return {
					error: hygieneProvenanceError(params.accessor, params.agentId, operation, readScope, groups),
					next: index,
				};
			}
			continue;
		}

		const evidenceResult = provenanceForEvidence(params.accessor, params.agentId, operation, readScope);
		if (evidenceResult.provenance === null) {
			return { error: evidenceResult.scopeMismatch ?? evidenceError(index, evidenceResult.unmatched), next: index };
		}
	}
	return { error: null, next: params.operations.length };
}

function operationPartitionInDb(db: ReadDb, agentId: string, passId?: string): DreamingPartition {
	if (passId !== undefined) return dreamingPassPartition(db, passId, agentId);
	assertDreamingAgent(db, agentId);
	return { agentId, compartmentId: null };
}

function preflightDreamingRequestInTx(
	db: WriteDb,
	params: ApplyDreamingOperationsParams,
	from: number,
): { readonly retries: readonly IndexedMessage[]; readonly next: number } {
	const retries: IndexedMessage[] = [];
	const partition = operationPartitionInDb(db, params.agentId, params.passId);
	const startedAt = performance.now();
	for (let index = from; index < params.operations.length; index += 1) {
		const operation = params.operations[index];
		if (operation === undefined) break;
		const retry = preflightOperationInTx(db, params, partition, operation);
		if (retry !== null) retries.push([index, retry]);
		if (stepBudgetSpent(startedAt)) return { retries, next: index + 1 };
	}
	return { retries, next: params.operations.length };
}

function preflightOperationInTx(
	db: WriteDb,
	params: ApplyDreamingOperationsParams,
	partition: DreamingPartition,
	operation: DreamingOperationRequest,
): string | null {
	if (operation.operation === FLAG_OP) {
		assertDreamingAttentionSubject(db, partition, stringField(operation.payload, "subjectRef"));
		return null;
	}
	const attentionId =
		operation.operation === DECLINE_ATTENTION_OP
			? stringField(operation.payload, "attentionId")
			: operation.provenance?.startsWith("attention:") && !operation.provenance.startsWith("attention:$")
				? operation.provenance.slice("attention:".length)
				: null;
	if (attentionId) assertDreamingMutationLabel(db, "dreaming_attention", attentionId, partition);
	if (operation.operation === DECLINE_ATTENTION_OP) return null;
	const applicator = toApplicatorPayload(
		params.accessor,
		params.agentId,
		operation.operation,
		operation.payload,
		partition.compartmentId,
	);
	if ("error" in applicator) throw new Error(applicator.error);
	try {
		assertOntologyOperationPartitionInTx(db, {
			agentId: params.agentId,
			passId: params.passId,
			readScope: params.readScope,
			operation: operation.operation,
			payload: applicator.payload,
			evidence: operation.evidence,
		});
		return null;
	} catch (error) {
		const message = errorMessage(error);
		if (!isRetryableOntologyItemError(message)) throw error;
		return message;
	}
}

function isRetryableOntologyItemError(message: string): boolean {
	return message === "person_identity_missing" || message === "evidence_citation_missing";
}

function existingReviewProposalId(
	db: WriteDb,
	params: {
		readonly agentId: string;
		readonly operation: string;
		readonly payload: Readonly<Record<string, unknown>>;
		readonly evidence: readonly unknown[];
		readonly passId?: string;
		readonly anyCompartment?: boolean;
	},
): string | null {
	const row = db
		.prepare(
			`SELECT id FROM ontology_proposals
			 WHERE agent_id = ? AND operation = ? AND status IN ('pending', 'applied', 'rejected')
			   AND payload = ? AND evidence = ? AND (? = 1 OR compartment_id IS ?)
			 ORDER BY updated_at DESC LIMIT 1`,
		)
		.get(
			params.agentId,
			params.operation,
			JSON.stringify(params.payload),
			JSON.stringify(params.evidence),
			params.anyCompartment === true ? 1 : 0,
			operationPartitionInDb(db, params.agentId, params.passId).compartmentId,
		) as { id?: unknown } | undefined;
	return typeof row?.id === "string" ? row.id : null;
}

function applyValidatedOperationBody(
	db: WriteDb,
	entry: ValidatedDreamingOperation,
	params: ApplyDreamingOperationsParams,
): DreamingOperationItem {
	if (entry.input === null) {
		if (entry.decline === true && entry.attentionId !== null) {
			const pending = db
				.prepare(
					`SELECT 1 FROM dreaming_attention
					 WHERE id = ? AND agent_id = ? AND resolved_at IS NULL`,
				)
				.get(entry.attentionId, params.agentId);
			if (pending == null) {
				return {
					index: entry.index,
					ok: false,
					error: "Attention record is not pending in this agent scope",
				};
			}
			db.prepare(
				`UPDATE dreaming_attention
				 SET resolved_at = datetime('now'), resolved_by_pass_id = ?, write_id = ?
				 WHERE id = ? AND agent_id = ? AND resolved_at IS NULL`,
			).run(params.passId ?? null, entry.writeId ?? null, entry.attentionId, params.agentId);
			return { index: entry.index, ok: true, result: { attentionId: entry.attentionId } };
		}
		return {
			index: entry.index,
			ok: true,
			result: { attentionId: mintFlagInTx(db, params, entry.index, entry.writeId) },
		};
	}

	if (CLAIM_VALUE_OPERATIONS.has(entry.input.operation)) {
		const claimValue =
			typeof entry.input.payload.value === "string"
				? entry.input.payload.value
				: typeof entry.input.payload.new_value === "string"
					? entry.input.payload.new_value
					: "";
		const relativeTime = findUnresolvedRelativeTime(claimValue);
		if (relativeTime !== null) {
			return {
				index: entry.index,
				ok: false,
				error: relativeTimeError(entry.index, entry.input.operation, relativeTime),
			};
		}
		const timing = { ...claimTimingPayload(entry.input.payload), ...snakeTimingFields(entry.input.payload) };
		const untimedDate = findUntimedIsoDate(claimValue, timing);
		if (untimedDate !== null) {
			return {
				index: entry.index,
				ok: false,
				error: untimedDateError(entry.index, entry.input.operation, untimedDate),
			};
		}
	}

	if (entry.reviewOnly) {
		const existingId = existingReviewProposalId(db, {
			agentId: params.agentId,
			passId: params.passId,
			operation: entry.input.operation,
			payload: entry.input.payload,
			evidence: entry.input.evidence ?? [],
		});
		if (existingId !== null) {
			return {
				index: entry.index,
				ok: true,
				result: { reviewRequired: true, deduped: true, proposalId: existingId },
			};
		}
		const created = createOntologyProposalsInTx(db, [
			{
				proposalId: entry.input.proposalId,
				author: SYSTEM_AUTHOR,
				agentId: params.agentId,
				passId: params.passId,
				readScope: params.readScope,
				operation: entry.input.operation,
				payload: entry.input.payload,
				confidence: entry.input.confidence,
				rationale: entry.input.reason,
				evidence: entry.input.evidence,
				risk: entry.input.risk,
				sourceKind: entry.input.sourceKind,
				sourceId: entry.input.sourceId,
				sourcePath: entry.input.sourcePath,
				sourceRoot: entry.input.sourceRoot,
				createdBy: params.actor,
			},
		]);
		return {
			index: entry.index,
			ok: true,
			proposal: created.items[0],
			result: { reviewRequired: true },
		};
	}

	if (entry.attentionId !== null) {
		const pending = db
			.prepare(
				`SELECT 1 FROM dreaming_attention
				 WHERE id = ? AND agent_id = ? AND resolved_at IS NULL`,
			)
			.get(entry.attentionId, params.agentId);
		if (pending == null) {
			return {
				index: entry.index,
				ok: false,
				error: "Attention already consumed by an earlier operation in this batch",
			};
		}
	}

	const batch = applyOntologyOperationBatchInTx(db, {
		author: SYSTEM_AUTHOR,
		agentId: params.agentId,
		passId: params.passId,
		readScope: params.readScope,
		actor: params.actor,
		operations: [entry.input],
		writeCaps: params.writeCaps,
	});
	if (entry.attentionId !== null) {
		db.prepare(
			`UPDATE dreaming_attention
			 SET resolved_at = datetime('now'), resolved_by_pass_id = ?
			 WHERE id = ? AND agent_id = ? AND resolved_at IS NULL`,
		).run(params.passId ?? null, entry.attentionId, params.agentId);
	}
	return {
		index: entry.index,
		ok: true,
		proposal: batch.items[0]?.proposal,
		result: batch.items[0]?.result,
	};
}

function applyValidatedOperationInTx(
	db: WriteDb,
	entry: ValidatedDreamingOperation,
	params: ApplyDreamingOperationsParams,
): DreamingOperationItem {
	if (entry.retryError !== undefined)
		return { index: entry.index, ok: false, error: entry.retryError, retryable: true };
	const savepoint = `signet_dream_op_${entry.index}`;
	db.exec(`SAVEPOINT ${savepoint}`);
	try {
		const partition = operationPartitionInDb(db, params.agentId, params.passId);
		if (entry.attentionId !== null) assertDreamingMutationLabel(db, "dreaming_attention", entry.attentionId, partition);
		const result = applyValidatedOperationBody(db, entry, params);
		db.exec(`RELEASE SAVEPOINT ${savepoint}`);
		return result;
	} catch (error) {
		db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
		db.exec(`RELEASE SAVEPOINT ${savepoint}`);
		return {
			index: entry.index,
			ok: false,
			error: error instanceof Error ? error.message : String(error),
			...(isRetryableOntologyItemError(error instanceof Error ? error.message : String(error))
				? { retryable: true }
				: {}),
		};
	}
}
export async function applyDreamingOperations(
	params: ApplyDreamingOperationsParams,
): Promise<ApplyDreamingOperationsResult> {
	if (params.operations.length === 0) return { ok: false, items: [], error: "operations are required" };
	if (params.operations.length > DREAMING_MAX_OPERATIONS_PER_REQUEST) {
		return {
			ok: false,
			items: [],
			error: `operations cannot exceed ${DREAMING_MAX_OPERATIONS_PER_REQUEST} items`,
		};
	}
	const allowedOperations = new Set<string>(DREAMING_OPERATION_IDS);
	for (const operation of params.operations) {
		if (!allowedOperations.has(operation.operation)) {
			return { ok: false, items: [], error: `Unsupported ontology proposal operation: ${operation.operation}` };
		}
		if (
			operation.confidence !== undefined &&
			(!Number.isFinite(operation.confidence) || operation.confidence < 0 || operation.confidence > 1)
		) {
			return { ok: false, items: [], error: "confidence must be a finite number between 0 and 1" };
		}
	}

	const { accessor, ...request } = params;
	const count = request.operations.length;
	let scope: DreamingOperationsScope;
	try {
		scope = await runStep(accessor, { kind: "scope", request }, (transact) => resolveScopeStep(transact, request));
	} catch (error) {
		return { ok: false, items: [], error: errorMessage(error) };
	}
	for (let from = 0; from < count; ) {
		const step = { kind: "check", request, scope, from } as const;
		const checked = await runStep(accessor, step, () => checkStep(accessor, step));
		if (checked.error !== null) return { ok: false, items: [], error: checked.error };
		from = checked.next;
	}

	const retries: IndexedMessage[] = [];
	try {
		for (let from = 0; from < count; ) {
			const step = { kind: "preflight", request, from } as const;
			const preflight = await runStep(accessor, step, (transact) => preflightStep(accessor, transact, step));
			retries.push(...preflight.retries);
			from = preflight.next;
		}
	} catch (error) {
		return { ok: false, items: [], error: errorMessage(error) };
	}
	const validated: ValidatedDreamingOperation[] = [];
	for (let from = 0; from < count; ) {
		const step = { kind: "validate", request, scope, retries, from } as const;
		const checked = await runStep(accessor, step, () => validateStep(accessor, step));
		if (checked.error !== null) return { ok: false, items: [], error: checked.error };
		validated.push(...checked.validated);
		from = checked.next;
	}

	const minted = new Map<number, string>();
	const items: DreamingOperationItem[] = [];
	for (const [from, entry] of validated.entries()) {
		if (entry.retryError !== undefined) {
			items.push({ index: entry.index, ok: false, error: entry.retryError, retryable: true });
			continue;
		}
		const flagAttentionId =
			entry.awaitingFlag === undefined ? null : (minted.get(entry.awaitingFlag.flagIndex) ?? null);
		const step = { kind: "write", request, scope, entry, writeId: randomUUID(), flagAttentionId } as const;
		const written = await runWriteStep(accessor, step, (transact) => writeStep(accessor, transact, step));
		if (written.kind === "not_applied") {
			return { ok: false, items, error: written.error, retryFrom: from, retryable: true };
		}
		const settled =
			written.kind === "committed"
				? { item: written.value, cause: "" }
				: await reconcileWrite(
						accessor,
						{ kind: "reconcile", request, scope, entry, writeId: step.writeId },
						written.error,
					);
		if ("error" in settled) {
			return { ok: false, items, error: settled.error, retryable: false, outcomeUnknown: [entry.index] };
		}
		if (settled.item === "not_applied") {
			return { ok: false, items, error: settled.cause, retryFrom: from, retryable: true };
		}
		const attentionId = flagAttentionIdOf(request, settled.item);
		if (attentionId !== null) minted.set(entry.index, attentionId);
		items.push(settled.item);
	}
	const ok = items.some((item) => item.ok);
	return { ok, items, ...(ok ? {} : { error: "No ontology operations applied" }) };
}

async function reconcileWrite(
	accessor: DbAccessor,
	step: Extract<DreamingOperationsStep, { readonly kind: "reconcile" }>,
	cause: string,
): Promise<
	{ readonly item: Exclude<ReconciledWrite, "unknown">; readonly cause: string } | { readonly error: string }
> {
	try {
		const item = await runStep(accessor, step, (transact) => reconcileStep(accessor, transact, step));
		if (item === "unknown") {
			return { error: `${cause}; the operation's outcome could not be confirmed in this request's scope` };
		}
		return { item, cause };
	} catch (error) {
		return { error: `${cause}; reconciliation failed: ${errorMessage(error)}` };
	}
}

function flagAttentionIdOf(request: DreamingOperationsRequest, item: DreamingOperationItem): string | null {
	if (!item.ok || request.operations[item.index]?.operation !== FLAG_OP) return null;
	const result = item.result;
	return typeof result === "object" &&
		result !== null &&
		"attentionId" in result &&
		typeof result.attentionId === "string"
		? result.attentionId
		: null;
}

type DreamingOperationsRequest = Omit<ApplyDreamingOperationsParams, "accessor">;
type IndexedMessage = readonly [number, string];

interface DreamingOperationsScope {
	readonly readScope: ReadScope;
	readonly compartmentId: number | null;
}

export type DreamingOperationsStep =
	| { readonly kind: "scope"; readonly request: DreamingOperationsRequest }
	| {
			readonly kind: "check";
			readonly request: DreamingOperationsRequest;
			readonly scope: DreamingOperationsScope;
			readonly from: number;
	  }
	| { readonly kind: "preflight"; readonly request: DreamingOperationsRequest; readonly from: number }
	| {
			readonly kind: "validate";
			readonly request: DreamingOperationsRequest;
			readonly scope: DreamingOperationsScope;
			readonly retries: readonly IndexedMessage[];
			readonly from: number;
	  }
	| {
			readonly kind: "write";
			readonly request: DreamingOperationsRequest;
			readonly scope: DreamingOperationsScope;
			readonly entry: ValidatedDreamingOperation;
			readonly writeId: string;
			readonly flagAttentionId: string | null;
	  }
	| {
			readonly kind: "reconcile";
			readonly request: DreamingOperationsRequest;
			readonly scope: DreamingOperationsScope;
			readonly entry: ValidatedDreamingOperation;
			readonly writeId: string;
	  };

type DreamingWriteOutcome<Value> =
	| { readonly kind: "committed"; readonly value: Value }
	| { readonly kind: "not_applied"; readonly error: string };

type DreamingWriteStepResult<Value> =
	| DreamingWriteOutcome<Value>
	| { readonly kind: "unknown"; readonly error: string };

export type DreamingTransact = <Result>(operation: (db: WriteDb) => Result) => Result | Promise<Result>;

function inlineTransact(accessor: DbAccessor): DreamingTransact {
	return async (operation) => await runWriteTxAsync(accessor, operation);
}

export async function runDreamingOperationsStep(
	accessor: DbAccessor,
	step: DreamingOperationsStep,
	transact: DreamingTransact,
): Promise<unknown> {
	if (step.kind === "scope") return await resolveScopeStep(transact, step.request);
	if (step.kind === "check") return checkStep(accessor, step);
	if (step.kind === "preflight") return await preflightStep(accessor, transact, step);
	if (step.kind === "validate") return validateStep(accessor, step);
	if (step.kind === "reconcile") return await reconcileStep(accessor, transact, step);
	return await writeStep(accessor, transact, step);
}

function stepSubmitOptions(step: DreamingOperationsStep): DbOwnerSubmitOptions {
	return {
		operation: `dreaming.operations.${step.kind}`,
		lane: "write",
		workloadClass: "maintenance",
		deadlineMs: DREAMING_STEP_DEADLINE_MS,
		estimatedWorkUnits: step.request.operations.length,
	};
}

async function runStep<Result>(
	accessor: DbAccessor,
	step: DreamingOperationsStep,
	inline: (transact: DreamingTransact) => Result | Promise<Result>,
): Promise<Result> {
	return await runDbOwnerDomainOperation(accessor, {
		runWithOwner: async (owner) =>
			await owner.submit<Result>({ kind: "dreaming_operations_step", input: step }, stepSubmitOptions(step)).result,
		runInline: () => inline(inlineTransact(accessor)),
	});
}

async function runWriteStep<Value>(
	accessor: DbAccessor,
	step: DreamingOperationsStep,
	inline: (transact: DreamingTransact) => Promise<DreamingWriteOutcome<Value>>,
): Promise<DreamingWriteStepResult<Value>> {
	const settle = async (outcome: Promise<DreamingWriteOutcome<Value>>): Promise<DreamingWriteStepResult<Value>> => {
		try {
			return await outcome;
		} catch (error) {
			const kind = error instanceof DbOwnerCancelledError && error.notApplied ? "not_applied" : "unknown";
			return { kind, error: errorMessage(error) };
		}
	};
	return await runDbOwnerDomainOperation<DreamingWriteStepResult<Value>>(accessor, {
		runWithOwner: async (owner) => {
			let handle: DbOwnerJobHandle<DreamingWriteOutcome<Value>>;
			try {
				handle = owner.submit({ kind: "dreaming_operations_step", input: step }, stepSubmitOptions(step));
			} catch (error) {
				return { kind: "not_applied", error: errorMessage(error) };
			}
			return await settle(handle.result);
		},
		runInline: () => settle(inline(inlineTransact(accessor))),
	});
}

async function reconcileStep(
	accessor: DbAccessor,
	transact: DreamingTransact,
	step: Extract<DreamingOperationsStep, { readonly kind: "reconcile" }>,
): Promise<ReconciledWrite> {
	const params = { ...step.request, accessor };
	return await transact((db) => reconciledItemInDb(db, params, step.scope, step.entry, step.writeId));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function stepBudgetSpent(startedAt: number): boolean {
	return performance.now() - startedAt >= DREAMING_STEP_BUDGET_MS;
}

async function resolveScopeStep(
	transact: DreamingTransact,
	request: DreamingOperationsRequest,
): Promise<DreamingOperationsScope> {
	const resolved = await transact((db) => {
		const partition = operationPartitionInDb(db, request.agentId, request.passId);
		return {
			scope: dreamingReadScope(db, partition.agentId, partition.compartmentId),
			compartmentId: partition.compartmentId,
		};
	});
	return {
		readScope: request.passId ? resolved.scope : (request.readScope ?? resolved.scope),
		compartmentId: resolved.compartmentId,
	};
}

function checkStep(
	accessor: DbAccessor,
	step: Extract<DreamingOperationsStep, { readonly kind: "check" }>,
): { readonly error: string | null; readonly next: number } {
	return validateRequestBeforeWrites(
		{ ...step.request, accessor },
		step.scope.readScope,
		step.scope.compartmentId,
		step.from,
	);
}

async function preflightStep(
	accessor: DbAccessor,
	transact: DreamingTransact,
	step: Extract<DreamingOperationsStep, { readonly kind: "preflight" }>,
): Promise<{ readonly retries: readonly IndexedMessage[]; readonly next: number }> {
	return await transact((db) => preflightDreamingRequestInTx(db, { ...step.request, accessor }, step.from));
}

function validateStep(
	accessor: DbAccessor,
	step: Extract<DreamingOperationsStep, { readonly kind: "validate" }>,
): { readonly error: string | null; readonly validated: readonly ValidatedDreamingOperation[]; readonly next: number } {
	const params = { ...step.request, accessor };
	const { readScope, compartmentId } = step.scope;
	const retries = new Map(step.retries);
	const validated: ValidatedDreamingOperation[] = [];
	const groups: DuplicateGroups = new Map();
	const startedAt = performance.now();
	for (let index = step.from; index < params.operations.length; index += 1) {
		const operation = params.operations[index];
		if (operation === undefined) break;
		const retryError = retries.get(index);
		if (retryError !== undefined) {
			validated.push({ index, input: null, attentionId: null, retryError });
		} else if (operation.operation === FLAG_OP) {
			validated.push({ index, input: null, attentionId: null });
		} else if (operation.operation === DECLINE_ATTENTION_OP) {
			const attentionId = stringField(operation.payload, "attentionId");
			if (attentionId === null) {
				return { error: "decline_attention requires payload.attentionId", validated: [], next: index };
			}
			validated.push({ index, input: null, attentionId, decline: true });
		} else {
			const entry = validateContentOperation(params, index, operation, readScope, compartmentId, groups);
			if (typeof entry === "string") return { error: entry, validated: [], next: index };
			validated.push(entry);
		}
		if (stepBudgetSpent(startedAt)) return { error: null, validated, next: index + 1 };
	}
	return { error: null, validated, next: params.operations.length };
}

function validateContentOperation(
	params: ApplyDreamingOperationsParams,
	index: number,
	operation: DreamingOperationRequest,
	readScope: ReadScope,
	compartmentId: number | null,
	groups: DuplicateGroups,
): ValidatedDreamingOperation | string {
	let provenance: DreamingOperationProvenance | null = null;
	let attentionId: string | null = null;
	let flagIndex: number | null = null;
	if (isStructuralWithoutCitation(operation)) {
		const structuralError = structuralProvenanceError(index, operation);
		if (structuralError !== null) return structuralError;
		provenance = structuralProvenance(params.passId);
	} else if (DREAMING_HYGIENE_ARCHIVE_OPERATIONS.has(operation.operation)) {
		flagIndex = sameBatchFlagIndex(
			params.accessor,
			params.agentId,
			params.operations,
			index,
			operation,
			readScope,
			groups,
		);
		const resolved =
			flagIndex === null ? attentionProvenance(params.accessor, params.agentId, operation, readScope, groups) : null;
		if (resolved !== null) {
			provenance = resolved.provenance;
			attentionId = resolved.attentionId;
		}
		if (provenance === null && flagIndex === null)
			return hygieneProvenanceError(params.accessor, params.agentId, operation, readScope, groups);
	} else {
		const evidenceResult = provenanceForEvidence(params.accessor, params.agentId, operation, readScope);
		provenance = evidenceResult.provenance;
		if (provenance === null) return evidenceResult.scopeMismatch ?? evidenceError(index, evidenceResult.unmatched);
	}
	const applicator = toApplicatorPayload(
		params.accessor,
		params.agentId,
		operation.operation,
		operation.payload,
		compartmentId,
	);
	if ("error" in applicator) return unresolvedTarget(index, operation.operation, applicator.error);
	if (flagIndex !== null) {
		return { index, input: null, attentionId: null, awaitingFlag: { flagIndex, payload: applicator.payload } };
	}
	if (provenance === null) return HYGIENE_PROVENANCE_ERROR;
	return {
		index,
		input: operationInput(operation, applicator.payload, provenance),
		attentionId,
		reviewOnly: operation.risk === "review_required" && !DREAMING_HYGIENE_ARCHIVE_OPERATIONS.has(operation.operation),
	};
}

async function writeStep(
	accessor: DbAccessor,
	transact: DreamingTransact,
	step: Extract<DreamingOperationsStep, { readonly kind: "write" }>,
): Promise<DreamingWriteOutcome<DreamingOperationItem>> {
	const params = { ...step.request, accessor };
	try {
		const value = await transact((db) =>
			withContentPassWrites(db, params.contentPassId, () => {
				const entry = resolveAwaitingFlagInTx(db, params, step.scope.readScope, step.entry, step.flagAttentionId);
				if ("ok" in entry) return entry;
				const input = entry.input === null ? null : { ...entry.input, proposalId: step.writeId };
				return applyValidatedOperationInTx(db, { ...entry, input, writeId: step.writeId }, params);
			}),
		);
		return { kind: "committed", value };
	} catch (error) {
		if (retiresDbOwner(error)) throw error;
		return { kind: "not_applied", error: errorMessage(error) };
	}
}
