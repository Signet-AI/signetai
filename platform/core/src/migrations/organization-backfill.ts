import { classificationsForWrite, compartmentFor, compartmentForWrite } from "../compartment-shards";
import type { MigrationDb } from "./contract";
export function backfillDreamingAliases(db: MigrationDb): void {
	db.exec(
		"CREATE INDEX _legacy_alias_creator ON ontology_proposals(agent_id,CAST(CASE WHEN json_valid(result) THEN json_extract(result,'$.aliasId') END AS TEXT)) WHERE operation='create_entity_alias' AND status='applied'",
	);
	try {
		const creator = `p.agent_id=entity_aliases.agent_id AND p.operation='create_entity_alias' AND p.status='applied' AND CAST(CASE WHEN json_valid(p.result) THEN json_extract(p.result,'$.aliasId') END AS TEXT)=entity_aliases.id`;
		db.exec(`
		UPDATE entity_aliases SET
			compartment_id=(SELECT p.compartment_id FROM ontology_proposals p WHERE ${creator} LIMIT 1),
			dreaming_pass_id=(SELECT p.dreaming_pass_id FROM ontology_proposals p WHERE ${creator} LIMIT 1)
		WHERE (SELECT COUNT(*) FROM ontology_proposals p WHERE ${creator})=1
		AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.derived_kind='alias' AND c.derived_id=entity_aliases.id AND c.agent_id=entity_aliases.agent_id);
		WITH creators AS (
			SELECT a.id AS alias_id,p.id AS proposal_id,a.agent_id,p.evidence
			FROM entity_aliases a JOIN ontology_proposals p ON p.agent_id=a.agent_id
			AND p.operation='create_entity_alias' AND p.status='applied'
			AND CAST(CASE WHEN json_valid(p.result) THEN json_extract(p.result,'$.aliasId') END AS TEXT)=a.id
			WHERE (SELECT COUNT(*) FROM ontology_proposals candidate WHERE candidate.agent_id=a.agent_id AND candidate.operation='create_entity_alias' AND candidate.status='applied' AND CAST(CASE WHEN json_valid(candidate.result) THEN json_extract(candidate.result,'$.aliasId') END AS TEXT)=a.id)=1
		), refs AS (
			SELECT c.*,CASE WHEN j.type='text' THEN j.value WHEN j.type='object' THEN json_extract(j.value,'$.source_ref') END AS ref
			FROM creators c,json_each(CASE WHEN json_valid(c.evidence) THEN CASE WHEN json_type(c.evidence)='array' THEN c.evidence ELSE '[]' END ELSE '[]' END) j
		), parsed AS (
			SELECT *,substr(ref,1,instr(ref,':')-1) AS kind,substr(ref,instr(ref,':')+1) AS source_id FROM refs WHERE instr(ref,':')>0
		), canonical AS (
			SELECT p.proposal_id,p.agent_id,p.kind,m.id AS evidence_id FROM parsed p JOIN memories m ON p.kind='memory' AND m.id=p.source_id AND m.agent_id=p.agent_id
			UNION ALL SELECT p.proposal_id,p.agent_id,p.kind,t.session_key FROM parsed p JOIN session_transcripts t ON p.kind='transcript' AND t.session_key=p.source_id AND t.agent_id=p.agent_id
			UNION ALL SELECT p.proposal_id,p.agent_id,p.kind,a.source_path FROM parsed p JOIN memory_artifacts a ON p.kind='artifact' AND a.source_path=p.source_id AND a.agent_id=p.agent_id
			UNION ALL SELECT p.proposal_id,p.agent_id,p.kind,s.id FROM parsed p JOIN session_summaries s ON p.kind='summary' AND s.id=p.source_id AND s.agent_id=p.agent_id
			UNION ALL SELECT p.proposal_id,p.agent_id,p.kind,a.id FROM parsed p JOIN entity_attributes a ON p.kind='attribute' AND a.id=p.source_id AND a.agent_id=p.agent_id
		)
		INSERT OR IGNORE INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id)
		SELECT 'proposal',proposal_id,agent_id,kind,evidence_id FROM canonical;
		INSERT OR IGNORE INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id)
		SELECT 'alias',a.id,a.agent_id,c.evidence_kind,c.evidence_id
		FROM entity_aliases a JOIN ontology_proposals p ON p.agent_id=a.agent_id
		AND p.operation='create_entity_alias' AND p.status='applied'
		AND CAST(CASE WHEN json_valid(p.result) THEN json_extract(p.result,'$.aliasId') END AS TEXT)=a.id
		JOIN evidence_citations c ON c.derived_kind='proposal' AND c.derived_id=p.id AND c.agent_id=a.agent_id
		WHERE (SELECT COUNT(*) FROM ontology_proposals candidate WHERE candidate.agent_id=a.agent_id AND candidate.operation='create_entity_alias' AND candidate.status='applied' AND CAST(CASE WHEN json_valid(candidate.result) THEN json_extract(candidate.result,'$.aliasId') END AS TEXT)=a.id)=1;
	`);
	} finally {
		db.exec("DROP INDEX _legacy_alias_creator");
	}
}

export function migrateMemoryHeadCitationKeys(db: MigrationDb): void {
	db.exec(`
		UPDATE evidence_citations SET evidence_id=(
			SELECT h.id FROM memory_head_revision_entries e JOIN memory_head_entries h
			ON h.agent_id=e.agent_id AND h.entry_id=e.entry_id AND h.compartment_id IS e.compartment_id
			WHERE e.agent_id=evidence_citations.agent_id AND json_array(e.revision,e.entry_id)=evidence_citations.derived_id
			AND h.entry_id=evidence_citations.evidence_id
		) WHERE derived_kind='head_revision' AND evidence_kind='attribute' AND EXISTS (
			SELECT 1 FROM memory_head_revision_entries e JOIN memory_head_entries h
			ON h.agent_id=e.agent_id AND h.entry_id=e.entry_id AND h.compartment_id IS e.compartment_id
			WHERE e.agent_id=evidence_citations.agent_id AND json_array(e.revision,e.entry_id)=evidence_citations.derived_id
			AND h.entry_id=evidence_citations.evidence_id
		);
		UPDATE evidence_citations SET derived_id=(
			SELECT json_array(e.revision_id,e.entry_id) FROM memory_head_revision_entries e
			WHERE e.agent_id=evidence_citations.agent_id AND json_array(e.revision,e.entry_id)=evidence_citations.derived_id
			AND e.revision_id IS NOT NULL
		) WHERE derived_kind='head_revision' AND EXISTS (
			SELECT 1 FROM memory_head_revision_entries e WHERE e.agent_id=evidence_citations.agent_id
			AND json_array(e.revision,e.entry_id)=evidence_citations.derived_id AND e.revision_id IS NOT NULL
		);
		UPDATE evidence_citations SET derived_id=(
			SELECT h.id FROM memory_head_entries h WHERE h.agent_id=evidence_citations.agent_id AND h.entry_id=evidence_citations.derived_id
		) WHERE derived_kind='head_entry' AND EXISTS (
			SELECT 1 FROM memory_head_entries h WHERE h.agent_id=evidence_citations.agent_id AND h.entry_id=evidence_citations.derived_id
		);
	`);
}
export function backfillImportRegistry(db: MigrationDb): void {
	db.exec(`CREATE TEMP TABLE _legacy_import_registry AS SELECT f.agent_id,f.source_id,f.content_hash,j.author_user_id,j.author_credential,j.created_at FROM source_import_files f JOIN source_import_jobs j ON j.id=f.job_id AND j.agent_id=f.agent_id WHERE f.source_id NOT LIKE 'reserved:%' AND length(f.content_hash)=64 AND f.content_hash NOT GLOB '*[^0-9a-f]*'
		UNION ALL SELECT a.agent_id,a.source_id,a.source_external_id AS content_hash,a.author_user_id,COALESCE((SELECT j.author_credential FROM document_import_jobs j WHERE j.source_id=a.source_id AND j.agent_id=a.agent_id),'system') AS author_credential,a.captured_at AS created_at FROM memory_artifacts a WHERE a.source_kind LIKE 'source_import_%' AND a.source_id IS NOT NULL AND length(a.source_external_id)=64 AND a.source_external_id NOT GLOB '*[^0-9a-f]*' ORDER BY created_at ASC`);
	const page = db.prepare(
		"SELECT rowid AS cursor,* FROM _legacy_import_registry WHERE rowid>? ORDER BY rowid LIMIT 256",
	);
	const insert = db.prepare(
		"INSERT OR IGNORE INTO import_content_registry(agent_id,source_id,content_hash,compartment_id,author_user_id,author_credential,created_at) VALUES(?,?,?,?,?,?,?)",
	);
	let cursor = 0;
	try {
		for (;;) {
			const rows = page.all(cursor);
			if (rows.length === 0) break;
			for (const row of rows) {
				if (typeof row.cursor !== "number") throw new Error("Invalid import registry cursor");
				cursor = row.cursor;
				if (
					typeof row.agent_id !== "string" ||
					typeof row.source_id !== "string" ||
					typeof row.content_hash !== "string"
				)
					throw new Error("Invalid imported source identity");
				const compartment = compartmentFor(
					db,
					classificationsForWrite(db, { agentId: row.agent_id, sourceId: row.source_id }),
				);
				insert.run(
					row.agent_id,
					row.source_id,
					row.content_hash,
					compartment,
					row.author_user_id,
					typeof row.author_credential === "string" ? row.author_credential : "system",
					row.created_at,
				);
			}
		}
	} finally {
		db.exec("DROP TABLE _legacy_import_registry");
	}
}
export function backfillColdProvenance(db: MigrationDb): void {
	let cursor = 0;
	for (;;) {
		const rows = db
			.prepare(
				"SELECT rowid AS cursor,memory_id,agent_id,original_row_json FROM memories_cold WHERE rowid>? AND provenance_resolved=0 ORDER BY rowid LIMIT 256",
			)
			.all(cursor);
		if (rows.length === 0) break;
		for (const row of rows) {
			if (typeof row.cursor !== "number") throw new Error("cold_provenance_cursor_invalid");
			cursor = row.cursor;
			const parent = db
				.prepare("SELECT agent_id,compartment_id,author_user_id FROM memories WHERE id=? LIMIT 2")
				.all(row.memory_id);
			const snapshot =
				typeof row.original_row_json === "string"
					? db
							.prepare(
								"SELECT json_extract(?,'$.agent_id') AS agent_id,json_extract(?,'$.compartment_id') AS compartment_id,json_extract(?,'$.author_user_id') AS author_user_id WHERE json_valid(?)",
							)
							.get(row.original_row_json, row.original_row_json, row.original_row_json, row.original_row_json)
					: undefined;
			const provenance = parent.length === 1 ? parent[0] : snapshot;
			if (
				!provenance ||
				typeof provenance.agent_id !== "string" ||
				!provenance.agent_id ||
				row.agent_id !== provenance.agent_id
			)
				continue;
			if (
				provenance.compartment_id !== null &&
				(typeof provenance.compartment_id !== "number" ||
					!db.prepare("SELECT 1 FROM compartments WHERE id=?").get(provenance.compartment_id))
			)
				continue;
			if (snapshot && typeof snapshot.agent_id === "string" && snapshot.agent_id !== provenance.agent_id) continue;
			const labels: string[] = [];
			let valid = true;
			for (const source of [provenance, snapshot]) {
				if (!source || source.compartment_id === null) continue;
				if (
					typeof source.compartment_id !== "number" ||
					!db.prepare("SELECT 1 FROM compartments WHERE id=?").get(source.compartment_id)
				) {
					valid = false;
					break;
				}
				for (const member of db
					.prepare("SELECT classification_id FROM compartment_members WHERE compartment_id=?")
					.all(source.compartment_id)) {
					if (typeof member.classification_id !== "string") throw new Error("cold_provenance_label_invalid");
					labels.push(member.classification_id);
				}
			}
			if (!valid) continue;
			db.prepare(
				"UPDATE memories_cold SET agent_id=?,compartment_id=?,author_user_id=?,provenance_resolved=1 WHERE rowid=?",
			).run(provenance.agent_id, compartmentFor(db, labels), provenance.author_user_id, cursor);
		}
	}
}
export function backfillCredentialAuthority(db: MigrationDb): void {
	db.exec("CREATE INDEX _legacy_key_creation ON audit_events(target_id,action,at)");
	try {
		db.exec(`
		CREATE INDEX IF NOT EXISTS idx_api_keys_parent ON api_keys(parent_key_id) WHERE parent_key_id IS NOT NULL;
		UPDATE api_keys SET parent_key_id=(
			SELECT substr(a.actor_credential,9) FROM audit_events a JOIN api_keys p ON p.id=substr(a.actor_credential,9)
			WHERE a.action='key.created' AND a.target_id=api_keys.id AND a.actor_credential LIKE 'api_key:%' AND p.user_id=api_keys.user_id
			ORDER BY a.at LIMIT 1
		) WHERE parent_key_id IS NULL;
		WITH RECURSIVE ancestry(child,id,parent_key_id,expires_at,revoked_at,depth) AS (
			SELECT id,id,parent_key_id,expires_at,revoked_at,0 FROM api_keys
			UNION ALL SELECT a.child,p.id,p.parent_key_id,p.expires_at,p.revoked_at,a.depth+1 FROM ancestry a JOIN api_keys p ON p.id=a.parent_key_id WHERE a.depth<64
		)
		UPDATE api_keys SET expires_at=(SELECT min(a.expires_at) FROM ancestry a WHERE a.child=api_keys.id),
			revoked_at=COALESCE(revoked_at,(SELECT min(a.revoked_at) FROM ancestry a WHERE a.child=api_keys.id))
		WHERE parent_key_id IS NOT NULL;
	`);
	} finally {
		db.exec("DROP INDEX _legacy_key_creation");
	}
}
export function backfillDreamingChildren(db: MigrationDb): void {
	for (const [table, parents] of [
		[
			"memory_entity_mentions",
			"SELECT agent_id,compartment_id FROM memories WHERE id=child.memory_id UNION ALL SELECT agent_id,compartment_id FROM entities WHERE id=child.entity_id",
		],
		[
			"derived_memory_sources",
			"SELECT agent_id,compartment_id FROM memories WHERE id=child.derived_memory_id UNION ALL SELECT agent_id,compartment_id FROM memories WHERE child.source_kind='memory' AND id=child.source_id UNION ALL SELECT agent_id,compartment_id FROM entity_attributes WHERE child.source_kind='ontology_claim' AND id=child.source_id",
		],
		["memory_history", "SELECT agent_id,compartment_id FROM memories WHERE id=child.memory_id"],
		[
			"relations",
			"SELECT agent_id,compartment_id FROM entities WHERE id=child.source_entity_id OR id=child.target_entity_id",
		],
	] as const) {
		const page = db.prepare(
			`SELECT child.*,child.rowid AS child_rowid FROM ${table} child NOT INDEXED WHERE child.rowid>? ORDER BY child.rowid LIMIT 256`,
		);
		const references: string[] = [];
		const parentSql = parents.replace(/child\.(\w+)/g, (_, column: string) => {
			references.push(column);
			return "?";
		});
		const parent = db.prepare(parentSql);
		const members = db.prepare("SELECT classification_id FROM compartment_members WHERE compartment_id=?");
		const update = db.prepare(`UPDATE ${table} SET agent_id=COALESCE(agent_id,?),compartment_id=? WHERE rowid=?`);
		let cursor = 0;
		for (;;) {
			const rows = page.all(cursor);
			if (rows.length === 0) break;
			for (const row of rows) {
				if (typeof row.child_rowid !== "number") throw new Error("Invalid Dreaming child cursor");
				cursor = row.child_rowid;
				const inherited = parent.all(...references.map((column) => row[column]));
				const agents = new Set(
					inherited.flatMap((parent) => (typeof parent.agent_id === "string" ? [parent.agent_id] : [])),
				);
				const labels = inherited.flatMap((parent) =>
					members
						.all(parent.compartment_id)
						.flatMap((member) => (typeof member.classification_id === "string" ? [member.classification_id] : [])),
				);
				update.run(agents.size === 1 ? [...agents][0] : null, compartmentFor(db, labels), row.child_rowid);
			}
		}
	}
}

export function backfillMessages(db: MigrationDb): void {
	if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cross_agent_messages'").get()) {
		let cursor = "";
		for (;;) {
			const rows = db
				.prepare("SELECT id,from_agent_id,from_session_key FROM cross_agent_messages WHERE id>? ORDER BY id LIMIT 2000")
				.all(cursor);
			if (!rows.length) break;
			for (const row of rows) {
				if (typeof row.id !== "string" || typeof row.from_agent_id !== "string")
					throw new Error("invalid_message_owner");
				const compartment = compartmentForWrite(db, {
					agentId: row.from_agent_id,
					sessionKey: typeof row.from_session_key === "string" ? row.from_session_key : null,
				});
				db.prepare("UPDATE cross_agent_messages SET compartment_id=? WHERE id=?").run(compartment, row.id);
				cursor = row.id;
			}
		}
	}
}
