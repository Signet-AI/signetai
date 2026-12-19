import { randomUUID } from "node:crypto";
import { coreCall } from "./index.ts";
import type { ClassificationVisibility, ReaderInput } from "./generated/index.ts";

export interface DreamingPartition {
	readonly agentId: string;
	readonly compartmentId: number | null;
}
export type ScopeSource = { readonly dreaming: DreamingPartition } | { readonly reader: ReaderInput };
export type DreamingMutationTable =
	| "entity_aliases"
	| "entities"
	| "entity_aspects"
	| "entity_attributes"
	| "entity_dependencies"
	| "memories"
	| "epistemic_assertions"
	| "ontology_contradictions"
	| "ontology_proposals"
	| "dreaming_attention"
	| "memory_head_entries"
	| "temporal_edges";
export type SemanticCitationKind =
	| "alias"
	| "attribute"
	| "memory"
	| "dependency"
	| "entity"
	| "aspect"
	| "assertion"
	| "proposal"
	| "contradiction"
	| "temporal_edge";
export type CitationEvidenceKind = "memory" | "artifact" | "transcript" | "summary" | "attribute";
export interface SemanticEvidenceCitation {
	readonly kind: CitationEvidenceKind;
	readonly id: string;
}
export interface DreamingEvidenceRecord {
	readonly compartmentId: number | null;
	readonly authorUserId: string | null;
}

function bridge<T>(db: object, op: string, input: Readonly<Record<string, unknown>>): T {
	return coreCall(db, `classifications.${op}`, input);
}
function mutation<T>(db: object, op: string, input: Readonly<Record<string, unknown>>): T {
	return bridge(db, op, { ...input, requestId: `bridge_${randomUUID()}`, now: new Date().toISOString() });
}

export function dreamingCompartments(db: object, agentId: string, compartmentId: number | null): readonly number[] {
	return bridge(db, "dreaming_read_scope", { agentId, compartmentId });
}
export function assertDreamingAgent(db: object, agentId: string): void {
	bridge<null>(db, "assert_dreaming_agent", { agentId });
}
export function dreamingPassPartition(db: object, passId: string, agentId?: string): DreamingPartition {
	return bridge(db, "dreaming_pass_partition", { passId, ...(agentId === undefined ? {} : { agentId }) });
}
export function assertDreamingMutationLabel(
	db: object,
	table: DreamingMutationTable,
	id: string,
	partition: DreamingPartition,
): void {
	bridge<null>(db, "assert_dreaming_mutation_label", { table, id, partition });
}
export function ontologyTargetLabels(
	db: object,
	agentId: string,
	scope: ScopeSource,
	payload: Readonly<Record<string, unknown>>,
): readonly number[] {
	return bridge(db, "ontology_target_labels", { agentId, scope, payload });
}
export function semanticWritePartition(
	db: object,
	agentId: string,
	scope: ScopeSource,
	evidence: readonly SemanticEvidenceCitation[],
	parents: readonly number[] = [],
): DreamingPartition {
	return mutation(db, "semantic_write_partition", { agentId, scope, evidence, parents });
}
export function dreamingEvidenceRecord(
	db: object,
	agentId: string,
	evidence: SemanticEvidenceCitation,
): DreamingEvidenceRecord | null {
	return bridge(db, "dreaming_evidence_record", { agentId, evidence: [evidence] });
}
export function evidenceCitation(
	db: object,
	partition: DreamingPartition,
	evidence: SemanticEvidenceCitation,
): { readonly authorUserId: string | null } {
	return bridge(db, "evidence_citation", { partition, evidence: [evidence] });
}
export function recordSemanticCitations(
	db: object,
	input: {
		readonly kind: SemanticCitationKind;
		readonly id: string;
		readonly partition: DreamingPartition;
		readonly evidence: readonly SemanticEvidenceCitation[];
	},
): void {
	mutation<null>(db, "record_semantic_citations", input);
}
export function assertDreamingAttentionSubject(db: object, partition: DreamingPartition, subject: string | null): void {
	bridge<null>(db, "assert_dreaming_attention_subject", { partition, subject });
}
export function admitImportSource(
	db: object,
	input: {
		readonly agentId: string;
		readonly sourceId: string;
		readonly labels: string | null;
		readonly authorUserId: string | null;
	},
): readonly string[] {
	return bridge(db, "admit_import_source", input);
}
export function reconcileSupersede(db: object, memoryId: string, cause: string): void {
	mutation<unknown>(db, "reconcile_supersede", { memoryId, cause });
}
export function detachNarrowingSupersede(db: object, memoryId: string, cause: string): string | null {
	return mutation(db, "detach_narrowing_supersede", { memoryId, cause });
}
export function supersedeAudienceCovers(db: object, memoryId: string, supersederId: string): boolean {
	return bridge(db, "supersede_audience_covers", { memoryId, supersederId });
}
export function userVisibility(db: object, userId: string): ClassificationVisibility {
	return bridge(db, "user_visibility", { authorUserId: userId });
}
