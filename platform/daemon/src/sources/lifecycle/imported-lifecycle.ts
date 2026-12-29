import { createHash, randomUUID } from "node:crypto";
import { coreCall, type ChangedRows } from "@signet/core-binding";
import { SOURCE_CHUNK_SOURCE_TYPE } from "@signet/core";
import type { WriteDb } from "../../db/owner/accessor";
import { dbOwnerMarkImportedSourceUnsupported } from "../../db/owner/runtime";
import { countChanges, syncVecDeleteByEmbeddingIds } from "../../db/owner/helpers";
import { reconcileOntologyContradictionsInTx } from "../../ontology/contradictions/state";
import { enqueueDreamingAttentionInTx } from "../../dreaming/passes/attention";

export interface MarkImportedSourceUnsupportedInput {
	readonly sourceId: string;
	readonly agentId: string;
	readonly principal: unknown;
	readonly reason?: string;
}

export interface MarkImportedSourceUnsupportedResult {
	readonly artifacts: number;
	readonly embeddings: number;
	readonly derivedMemories: number;
	readonly entities: number;
	readonly aspects: number;
	readonly attributes: number;
	readonly dependencies: number;
}
export function markImportedSourceUnsupported(
	input: MarkImportedSourceUnsupportedInput,
): Promise<MarkImportedSourceUnsupportedResult> {
	return dbOwnerMarkImportedSourceUnsupported(input);
}

export function markImportedSourceUnsupportedInTx(
	db: WriteDb,
	input: MarkImportedSourceUnsupportedInput,
): MarkImportedSourceUnsupportedResult {
	const sourceId = input.sourceId.trim();
	const agentId = input.agentId.trim();
	if (!sourceId || !agentId)
		return { artifacts: 0, embeddings: 0, derivedMemories: 0, entities: 0, aspects: 0, attributes: 0, dependencies: 0 };
	const now = new Date().toISOString();
	const reason = input.reason?.trim() || "imported source removed";
	db.prepare(
		`INSERT INTO imported_source_lifecycle
		 (id, source_id, agent_id, status, reason, removed_at, created_at, updated_at)
		 VALUES (?, ?, ?, 'unsupported', ?, ?, ?, ?)
		 ON CONFLICT(source_id, agent_id) DO UPDATE SET
		   status = 'unsupported', reason = excluded.reason,
		   removed_at = excluded.removed_at, updated_at = excluded.updated_at,
		   reviewed_at = NULL`,
	).run(
		`import-lifecycle:${createHash("sha256").update(`${agentId}\0${sourceId}`).digest("hex")}`,
		sourceId,
		agentId,
		reason,
		now,
		now,
		now,
	);

	const artifacts = countChanges(
		db.prepare("DELETE FROM memory_artifacts WHERE agent_id = ? AND source_id = ?").run(agentId, sourceId),
	);
	db.prepare("DELETE FROM dreaming_evidence_consumption WHERE agent_id = ? AND source_entry_id = ?").run(
		agentId,
		sourceId,
	);
	db.prepare("DELETE FROM dreaming_evidence_reviews WHERE agent_id = ? AND source_entry_id = ?").run(agentId, sourceId);
	const prefix = `${sourceId}:`;
	const embeddingRows = db
		.prepare(
			`SELECT id FROM embeddings
			 WHERE agent_id = ? AND source_type = ? AND source_id >= ? AND source_id < ?`,
		)
		.all(agentId, SOURCE_CHUNK_SOURCE_TYPE, prefix, `${prefix}\uffff`) as Array<{ id: string }>;
	const embeddingIds = embeddingRows.map((row) => row.id);
	if (!syncVecDeleteByEmbeddingIds(db, embeddingIds)) {
		throw new Error("failed to reconcile vec_embeddings before imported-source cleanup");
	}
	if (embeddingIds.length > 0) {
		const stmt = db.prepare("DELETE FROM embeddings WHERE id = ?");
		for (const id of embeddingIds) stmt.run(id);
	}

	const derivedMemories = coreCall<ChangedRows>(db, "domain.parent", {
		header: {
			requestId: randomUUID(),
			now,
			deadlineMs: 5_000,
			actor: { kind: "principal", principal: input.principal },
			target: { kind: "agent", scope: { agentId, project: null, sessionKey: null, compartmentId: null } },
		},
		operation: { op: "lineage.invalidateImportedSource", input: { sourceId } },
	}).changed;

	const entityIds = db
		.prepare("SELECT id FROM entities WHERE agent_id = ? AND source_id = ?")
		.all(agentId, sourceId) as Array<{ id: string }>;
	const entityIdValues = entityIds.map((row) => row.id);
	const archiveReason = `unsupported source: ${reason}`;
	const entities = countChanges(
		db
			.prepare(
				`UPDATE entities SET status = 'archived', archived_at = ?, archived_by = ?, archive_reason = ?, updated_at = ?
			 WHERE agent_id = ? AND source_id = ? AND status = 'active'`,
			)
			.run(now, "source-lifecycle", archiveReason, now, agentId, sourceId),
	);
	let aspects = 0;
	if (entityIdValues.length > 0) {
		aspects = countChanges(
			db
				.prepare(
					`UPDATE entity_aspects SET status = 'archived', archived_at = ?, archived_by = ?, archive_reason = ?, updated_at = ?
				 WHERE agent_id = ? AND status = 'active'
				   AND entity_id IN (${entityIdValues.map(() => "?").join(", ")})`,
				)
				.run(now, "source-lifecycle", archiveReason, now, agentId, ...entityIdValues),
		);
	}
	const attributes = countChanges(
		db
			.prepare(
				`UPDATE entity_attributes SET status = 'archived', archived_at = ?, archived_by = ?, archive_reason = ?, updated_at = ?
			 WHERE agent_id = ? AND source_id = ? AND status = 'active'`,
			)
			.run(now, "source-lifecycle", archiveReason, now, agentId, sourceId),
	);
	const dependencies = countChanges(
		db
			.prepare(
				`UPDATE entity_dependencies SET status = 'archived', archived_at = ?, archived_by = ?, archive_reason = ?, updated_at = ?
			 WHERE agent_id = ? AND source_id = ? AND status = 'active'`,
			)
			.run(now, "source-lifecycle", archiveReason, now, agentId, sourceId),
	);
	reconcileOntologyContradictionsInTx(db, { agentId, sourceId });
	for (const entityId of entityIdValues) reconcileOntologyContradictionsInTx(db, { agentId, entityId });

	enqueueDreamingAttentionInTx(db, {
		agentId,
		kind: "hygiene",
		subjectRef: `source:${sourceId}`,
		details: { sourceId, reason: "import-source-removed", lifecycle: "unsupported" },
		priority: 90,
	});
	return {
		artifacts,
		embeddings: embeddingIds.length,
		derivedMemories,
		entities,
		aspects,
		attributes,
		dependencies,
	};
}
