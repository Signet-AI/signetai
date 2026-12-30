use crate::compartments::{columns, compartment_for, definition, query, replace, run};
use crate::{Connection, Result};
use crate::{Error, Value};
use std::collections::BTreeSet;
fn object_exists(conn: &mut dyn Connection, name: &str) -> Result<bool> {
    Ok(!query(
        conn,
        "SELECT 1 FROM sqlite_master WHERE name=?",
        &[name.into()],
    )?
    .is_empty())
}
fn rewrite(pattern: &str, text: &str, replacement: &str) -> Result<String> {
    Ok(regex::Regex::new(pattern)
        .map_err(|e| Error::Invalid(e.to_string()))?
        .replace(text, replacement)
        .into_owned())
}
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[
        "dreaming_evidence_leases",
        "dreaming_classification_epoch",
        "dreaming_pass_classification_epochs",
    ],
    indexes: &[
        "idx_dreaming_evidence_lease_partition",
        "idx_dreaming_evidence_consumption_partition",
        "idx_dreaming_evidence_consumption_label",
        "idx_dreaming_evidence_reviews_partition",
        "idx_dreaming_evidence_reviews_label",
        "idx_dreaming_evidence_exclusions_partition",
        "idx_dreaming_evidence_exclusions_label",
        "idx_entities_partition_name",
        "idx_entity_aspects_partition_name",
        "idx_memory_head_entries_partition",
        "idx_dreaming_attention_partition",
        "idx_head_revision_identity_citation",
        "idx_dreaming_evidence_leases_pass",
        "idx_dreaming_history_nodes_partition",
        "idx_dreaming_history_nodes_pass",
        "idx_dreaming_state_partition",
        "idx_memory_artifacts_dreaming_partition_path",
        "idx_memory_artifacts_dreaming_partition_sha",
        "idx_memory_entity_mentions_compartment",
        "idx_derived_memory_sources_compartment",
        "idx_memory_history_compartment",
        "idx_relations_compartment",
        "idx_dreaming_citation_purge_lookup",
        "idx_entity_aliases_compartment",
        "idx_memory_head_revisions_partition",
        "idx_memory_head_revision_entries_partition",
        "idx_memory_head_publications_partition",
    ],
    verify: None,
    columns: &[
        super::ColumnArtifact {
            table: "memory_entity_mentions",
            column: "agent_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_entity_mentions",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_entity_mentions",
            column: "dreaming_pass_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "derived_memory_sources",
            column: "agent_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "derived_memory_sources",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "derived_memory_sources",
            column: "dreaming_pass_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_history",
            column: "agent_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_history",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_history",
            column: "dreaming_pass_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "relations",
            column: "agent_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "relations",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "relations",
            column: "dreaming_pass_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "entity_aliases",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "entity_aliases",
            column: "dreaming_pass_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "ontology_proposals",
            column: "dreaming_pass_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "dreaming_evidence_consumption",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "dreaming_evidence_reviews",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "dreaming_evidence_exclusions",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "entities",
            column: "dreaming_pass_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "dreaming_attention",
            column: "dreaming_pass_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "dreaming_state",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_head_revisions",
            column: "is_current",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_head_entries",
            column: "pass_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_head_entries",
            column: "id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_head_revision_entries",
            column: "pass_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_head_revision_entries",
            column: "revision_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_head_revisions",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memory_head_publications",
            column: "compartment_id",
            optional: false,
        },
    ],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let triggers = query(
        conn,
        "SELECT name FROM sqlite_master WHERE type='trigger' AND (name GLOB '*_evidence_purge' OR name GLOB '*_citation_purge')",
        &[],
    )?;
    for i in 0..triggers.len() {
        let name = triggers
            .value(i, "name")
            .and_then(Value::as_str)
            .ok_or_else(|| Error::Invalid("Invalid evidence purge trigger".into()))?;
        conn.execute_batch(&format!("DROP TRIGGER \"{}\"", name.replace('"', "\"\"")))?;
    }
    for (table, column, declaration) in [
        ("ontology_proposals", "dreaming_pass_id", "TEXT"),
        ("entities", "dreaming_pass_id", "TEXT"),
        ("dreaming_attention", "dreaming_pass_id", "TEXT"),
        ("memory_head_revisions", "compartment_id", "INTEGER"),
        ("memory_head_publications", "compartment_id", "INTEGER"),
    ] {
        if !columns(conn, table)?.contains(column) {
            conn.execute_batch(&format!(
                r###"ALTER TABLE {table} ADD COLUMN {column} {declaration}"###
            ))?;
        }
    }
    if columns(conn, "dreaming_classification_epoch")?.contains("id") {
        conn.execute_batch(
            r###"
			DROP TRIGGER IF EXISTS dreaming_pass_classification_epoch;
			DROP TRIGGER IF EXISTS dreaming_pass_completion_epoch;
			DROP TRIGGER IF EXISTS dreaming_classification_epoch_insert;
			DROP TRIGGER IF EXISTS dreaming_classification_epoch_update;
			DROP TRIGGER IF EXISTS dreaming_classification_epoch_delete;
			DROP TRIGGER IF EXISTS dreaming_evidence_lease_insert;
			DROP TRIGGER IF EXISTS dreaming_evidence_lease_update;
			DROP TABLE dreaming_classification_epoch;
		"###,
        )?;
    }
    conn.execute_batch(r###"
		CREATE TABLE IF NOT EXISTS dreaming_classification_epoch (
			agent_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0
		);
		CREATE TABLE IF NOT EXISTS dreaming_pass_classification_epochs (
			pass_id TEXT NOT NULL, agent_id TEXT NOT NULL, epoch INTEGER NOT NULL,
			PRIMARY KEY(pass_id,agent_id), FOREIGN KEY(pass_id) REFERENCES dreaming_passes(id) ON DELETE CASCADE
		);
		CREATE VIEW IF NOT EXISTS dreaming_classification_job_agents AS
			SELECT j.id AS job_id, json_extract(j.params_json,'$.target.agentId') AS agent_id
			FROM org_jobs j WHERE j.kind IN ('classify','unclassify') AND j.status IN ('pending','running');
		CREATE VIEW IF NOT EXISTS dreaming_pass_fences AS
			SELECT p.id AS pass_id, (
				EXISTS(SELECT 1 FROM dreaming_pass_classification_epochs s WHERE s.pass_id=p.id AND s.agent_id=p.agent_id)
				AND NOT EXISTS(SELECT 1 FROM dreaming_pass_classification_epochs s
					LEFT JOIN dreaming_classification_epoch e ON e.agent_id=s.agent_id
					WHERE s.pass_id=p.id AND (s.epoch != COALESCE(e.epoch,0)
						OR EXISTS(SELECT 1 FROM dreaming_classification_job_agents j WHERE j.agent_id=s.agent_id)))
			) AS valid FROM dreaming_passes p;
		CREATE TRIGGER IF NOT EXISTS dreaming_pass_agent_policy BEFORE INSERT ON dreaming_passes
		WHEN EXISTS(SELECT 1 FROM agents a WHERE a.id=NEW.agent_id AND (a.archived_at IS NOT NULL OR
			(a.kind='organization' AND EXISTS(SELECT 1 FROM organization o WHERE o.id=1 AND o.claimed_at IS NOT NULL AND o.agent_model='personal'))))
		BEGIN SELECT RAISE(ABORT,'org_policy'); END;
		CREATE TRIGGER IF NOT EXISTS dreaming_pass_classification_epoch AFTER INSERT ON dreaming_passes BEGIN
			INSERT INTO dreaming_pass_classification_epochs(pass_id,agent_id,epoch)
			WITH RECURSIVE scopes(agent_id,rest) AS (
				SELECT NEW.agent_id, COALESCE(NULLIF(NEW.scope_key,''),NEW.agent_id) || ','
				UNION ALL SELECT substr(rest,1,instr(rest,',')-1),substr(rest,instr(rest,',')+1) FROM scopes WHERE rest!=''
			)
			SELECT NEW.id,s.agent_id,COALESCE(e.epoch,0) FROM scopes s LEFT JOIN dreaming_classification_epoch e ON e.agent_id=s.agent_id
			WHERE s.agent_id!='' GROUP BY s.agent_id;
		END;
		CREATE TRIGGER IF NOT EXISTS dreaming_pass_scope_classification_epoch AFTER UPDATE OF scope_key ON dreaming_passes
		WHEN NEW.status='running' BEGIN
			INSERT OR IGNORE INTO dreaming_pass_classification_epochs(pass_id,agent_id,epoch)
			WITH RECURSIVE scopes(agent_id,rest) AS (
				SELECT NEW.agent_id, COALESCE(NULLIF(NEW.scope_key,''),NEW.agent_id) || ','
				UNION ALL SELECT substr(rest,1,instr(rest,',')-1),substr(rest,instr(rest,',')+1) FROM scopes WHERE rest!=''
			)
			SELECT NEW.id,s.agent_id,COALESCE(e.epoch,0) FROM scopes s LEFT JOIN dreaming_classification_epoch e ON e.agent_id=s.agent_id
			WHERE s.agent_id!='' GROUP BY s.agent_id;
		END;
		CREATE TRIGGER IF NOT EXISTS dreaming_pass_completion_epoch BEFORE UPDATE OF status ON dreaming_passes
		WHEN OLD.status='running' AND NEW.status='completed' AND NOT EXISTS(SELECT 1 FROM dreaming_pass_fences WHERE pass_id=NEW.id AND valid=1)
		BEGIN SELECT RAISE(ABORT,'compartment_mismatch'); END;
		CREATE TABLE IF NOT EXISTS dreaming_evidence_leases (
			agent_id TEXT NOT NULL,
			compartment_id INTEGER CHECK (compartment_id IS NULL OR compartment_id > 0),
			source_kind TEXT NOT NULL CHECK (source_kind IN ('memory', 'artifact', 'transcript', 'summary')),
			source_id TEXT NOT NULL,
			pass_id TEXT NOT NULL,
			leased_at TEXT NOT NULL,
			expires_at TEXT NOT NULL
		);
		CREATE UNIQUE INDEX IF NOT EXISTS idx_dreaming_evidence_lease_partition
		ON dreaming_evidence_leases (agent_id, COALESCE(compartment_id, 0), source_kind, source_id);
		CREATE INDEX IF NOT EXISTS idx_dreaming_evidence_leases_pass ON dreaming_evidence_leases (pass_id);
	"###)?;
    for operation in ["INSERT", "UPDATE", "DELETE"] {
        let suffix = operation.to_lowercase();
        let agents = match operation {
            "INSERT" => "NEW.agent_id",
            "DELETE" => "OLD.agent_id",
            _ => "OLD.agent_id,NEW.agent_id",
        };
        let targets = if operation == "UPDATE" {
            "SELECT OLD.agent_id UNION SELECT NEW.agent_id".into()
        } else {
            format!("SELECT {agents}")
        };
        conn.execute_batch(&format!(
            r###"CREATE TRIGGER IF NOT EXISTS dreaming_classification_epoch_{suffix}
		AFTER {operation} ON classification_assignments BEGIN
			INSERT OR IGNORE INTO dreaming_classification_epoch(agent_id,epoch)
			SELECT agent_id,0 FROM ({targets}) WHERE agent_id IS NOT NULL;
			UPDATE dreaming_classification_epoch SET epoch=epoch+1 WHERE agent_id IN ({agents});
		END;"###
        ))?;
    }
    partition_dreaming_keys(conn)?;
    partition_memory_heads(conn)?;
    if !object_exists(conn, "idx_head_revision_identity_citation")? {
        conn.execute_batch(r###"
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
		DROP INDEX IF EXISTS idx_head_revision_citation;
		CREATE INDEX idx_head_revision_identity_citation ON memory_head_revision_entries(agent_id,json_array(revision_id,entry_id));
	"###)?;
    }
    if !object_exists(conn, "idx_dreaming_history_nodes_partition")? {
        conn.execute_batch(r###"
		CREATE TABLE dreaming_history_nodes_v179 (
			agent_id TEXT NOT NULL, scope_key TEXT NOT NULL, level INTEGER NOT NULL, idx INTEGER NOT NULL,
			pass_id TEXT, text TEXT NOT NULL, tokens_input INTEGER, tokens_output INTEGER, tokens_cache_read INTEGER,
			created_at TEXT NOT NULL DEFAULT (datetime('now')), compartment_id INTEGER
		);
		INSERT INTO dreaming_history_nodes_v179
			(agent_id,scope_key,level,idx,pass_id,text,tokens_input,tokens_output,tokens_cache_read,created_at,compartment_id)
		SELECT agent_id,scope_key,level,idx,pass_id,text,tokens_input,tokens_output,tokens_cache_read,created_at,compartment_id
		FROM dreaming_history_nodes;
		DROP TABLE dreaming_history_nodes;
		ALTER TABLE dreaming_history_nodes_v179 RENAME TO dreaming_history_nodes;
		CREATE UNIQUE INDEX idx_dreaming_history_nodes_partition
		ON dreaming_history_nodes(agent_id,scope_key,COALESCE(compartment_id,0),level,idx);
		CREATE UNIQUE INDEX idx_dreaming_history_nodes_pass ON dreaming_history_nodes(pass_id) WHERE pass_id IS NOT NULL;
		CREATE INDEX idx_dreaming_history_nodes_compartment ON dreaming_history_nodes(agent_id,compartment_id);
	"###)?;
    }
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_memory_artifacts_dreaming_partition_path ON memory_artifacts(agent_id,compartment_id,source_path)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_memory_artifacts_dreaming_partition_sha ON memory_artifacts(agent_id,compartment_id,source_sha256,COALESCE(source_id,''),COALESCE(is_deleted,0),captured_at DESC,source_path)"###)?;
    if !object_exists(conn, "idx_dreaming_state_partition")? {
        conn.execute_batch(r###"
		CREATE TABLE dreaming_state_v179 (
			agent_id TEXT NOT NULL, compartment_id INTEGER,
			tokens_since_last_pass INTEGER NOT NULL DEFAULT 0,
			consecutive_failures INTEGER NOT NULL DEFAULT 0,
			last_pass_at TEXT, last_pass_id TEXT, last_pass_mode TEXT, evidence_cursor TEXT, last_failure_at TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		INSERT INTO dreaming_state_v179(agent_id,tokens_since_last_pass,consecutive_failures,last_pass_at,last_pass_id,last_pass_mode,evidence_cursor,last_failure_at,created_at,updated_at)
			SELECT agent_id,tokens_since_last_pass,consecutive_failures,last_pass_at,last_pass_id,last_pass_mode,evidence_cursor,last_failure_at,created_at,updated_at FROM dreaming_state;
		DROP TABLE dreaming_state;
		ALTER TABLE dreaming_state_v179 RENAME TO dreaming_state;
		CREATE UNIQUE INDEX idx_dreaming_state_partition ON dreaming_state(agent_id,COALESCE(compartment_id,0));
	"###)?;
    }
    partition_evidence_progress(conn)?;
    upgrade_dreaming_children(conn, &_ctx.now)?;
    if !columns(conn, "entity_aliases")?.contains("compartment_id") {
        conn.execute_batch(r###"ALTER TABLE entity_aliases ADD COLUMN compartment_id INTEGER REFERENCES compartments(id)"###)?;
    }
    if !columns(conn, "entity_aliases")?.contains("dreaming_pass_id") {
        conn.execute_batch(r###"ALTER TABLE entity_aliases ADD COLUMN dreaming_pass_id TEXT"###)?;
    }
    conn.execute_batch(r###"
		DROP INDEX IF EXISTS idx_entity_aliases_active_unique;
		CREATE UNIQUE INDEX idx_entity_aliases_active_unique ON entity_aliases(agent_id, canonical_alias, COALESCE(compartment_id, 0)) WHERE status = 'active';
		CREATE INDEX IF NOT EXISTS idx_entity_aliases_compartment ON entity_aliases(agent_id, compartment_id);
	"###)?;
    let definition = definition(conn, "evidence_citations")?;
    if !definition.is_some_and(|s| {
        s.contains("'attention'") && s.contains("'community'") && s.contains("'alias'")
    }) {
        conn.execute_batch(r###"
		CREATE TABLE evidence_citations_v179 (
			derived_kind TEXT NOT NULL CHECK(derived_kind IN ('attribute','memory','dependency','entity','aspect','assertion','head_entry','reflection','contradiction','head_revision','proposal','telemetry','temporal_edge','attention','community','alias')),
			derived_id TEXT NOT NULL, agent_id TEXT NOT NULL,
			evidence_kind TEXT NOT NULL CHECK(evidence_kind IN ('memory','transcript','artifact','summary','attribute')),
			evidence_id TEXT NOT NULL,
			PRIMARY KEY(derived_kind,derived_id,evidence_kind,evidence_id)
		);
		INSERT INTO evidence_citations_v179 SELECT derived_kind,derived_id,agent_id,evidence_kind,evidence_id FROM evidence_citations;
		DROP TABLE evidence_citations;
		ALTER TABLE evidence_citations_v179 RENAME TO evidence_citations;
		CREATE INDEX idx_evidence_citations_reverse ON evidence_citations(agent_id,evidence_kind,evidence_id);
	"###)?;
    }
    conn.execute_batch(r###"CREATE INDEX _legacy_alias_creator ON ontology_proposals(agent_id,CAST(CASE WHEN json_valid(result) THEN json_extract(result,'$.aliasId') END AS TEXT)) WHERE operation='create_entity_alias' AND status='applied'"###)?;
    let result = conn.execute_batch(r###"
		UPDATE entity_aliases SET
			compartment_id=(SELECT p.compartment_id FROM ontology_proposals p WHERE p.agent_id=entity_aliases.agent_id AND p.operation='create_entity_alias' AND p.status='applied' AND CAST(CASE WHEN json_valid(p.result) THEN json_extract(p.result,'$.aliasId') END AS TEXT)=entity_aliases.id LIMIT 1),
			dreaming_pass_id=(SELECT p.dreaming_pass_id FROM ontology_proposals p WHERE p.agent_id=entity_aliases.agent_id AND p.operation='create_entity_alias' AND p.status='applied' AND CAST(CASE WHEN json_valid(p.result) THEN json_extract(p.result,'$.aliasId') END AS TEXT)=entity_aliases.id LIMIT 1)
		WHERE (SELECT COUNT(*) FROM ontology_proposals p WHERE p.agent_id=entity_aliases.agent_id AND p.operation='create_entity_alias' AND p.status='applied' AND CAST(CASE WHEN json_valid(p.result) THEN json_extract(p.result,'$.aliasId') END AS TEXT)=entity_aliases.id)=1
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
	"###);
    conn.execute_batch(r###"DROP INDEX _legacy_alias_creator"###)?;
    result?;
    partition_ontology_keys(conn)?;
    install_person_identity_owner(conn)?;
    for operation in ["INSERT", "UPDATE"] {
        let suffix = operation.to_lowercase();
        conn.execute_batch(&format!(r###"CREATE TRIGGER IF NOT EXISTS dreaming_evidence_lease_{suffix}
		BEFORE {operation} ON dreaming_evidence_leases BEGIN
			SELECT CASE WHEN NOT EXISTS (
				SELECT 1 FROM dreaming_passes p JOIN dreaming_pass_fences f ON f.pass_id = p.id
				WHERE p.id = NEW.pass_id AND p.status = 'running'
				AND p.compartment_id IS NEW.compartment_id AND f.valid = 1
				AND instr(',' || COALESCE(NULLIF(p.scope_key, ''), p.agent_id) || ',', ',' || NEW.agent_id || ',') > 0
			) THEN RAISE(ABORT, 'compartment_mismatch') END;
			SELECT CASE WHEN EXISTS (
				SELECT 1 FROM agents a WHERE a.id = NEW.agent_id AND (a.archived_at IS NOT NULL OR
				(a.kind = 'organization' AND EXISTS (SELECT 1 FROM organization o
				WHERE o.id = 1 AND o.claimed_at IS NOT NULL AND o.agent_model = 'personal')))
			) THEN RAISE(ABORT, 'org_policy') END;
			SELECT CASE WHEN NOT EXISTS (
				SELECT 1 FROM memories WHERE NEW.source_kind = 'memory' AND id = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id AND is_deleted = 0
				UNION ALL SELECT 1 FROM memory_artifacts WHERE NEW.source_kind = 'artifact' AND source_path = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id AND is_deleted = 0
				UNION ALL SELECT 1 FROM session_transcripts WHERE NEW.source_kind = 'transcript' AND session_key = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id
				UNION ALL SELECT 1 FROM session_summaries WHERE NEW.source_kind = 'summary' AND id = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id
			) THEN RAISE(ABORT, 'compartment_mismatch') END;
		END;"###))?;
    }
    super::v177_classifications::install_evidence_purge_lifecycle(conn)?;

    Ok(())
}
fn partition_dreaming_keys(conn: &mut dyn Connection) -> Result<()> {
    for (table, constraint, key, expression) in [
        (
            "memory_head_entries",
            "PRIMARY KEY(agent_id, entry_id)",
            "agent_id,entry_id,COALESCE(compartment_id,0)",
            r"(?i),\s*PRIMARY KEY\s*\(\s*agent_id\s*,\s*entry_id\s*\)",
        ),
        (
            "dreaming_attention",
            "UNIQUE(agent_id, kind, subject_ref)",
            "agent_id,kind,subject_ref,COALESCE(compartment_id,0)",
            r"(?i),\s*UNIQUE\s*\(\s*agent_id\s*,\s*kind\s*,\s*subject_ref\s*\)",
        ),
    ] {
        let index = format!("idx_{table}_partition");
        if object_exists(conn, &index)? {
            continue;
        }
        let schema = definition(conn, table)?
            .ok_or_else(|| Error::Invalid("Missing Dreaming table".into()))?;
        let rewritten = replace(expression, &schema, "")?;
        if rewritten == schema {
            return Err(Error::Invalid(format!(
                "Missing Dreaming legacy key: {constraint}"
            )));
        }
        let objects = query(
            conn,
            "SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL",
            &[table.into()],
        )?;
        let temporary = format!("{table}_partition_v179");
        let identity = if table == "memory_head_entries" {
            rewrite(
                r"(?i)(CREATE TABLE[^(]+\()",
                &rewritten,
                "${1}id TEXT NOT NULL UNIQUE,",
            )?
        } else {
            rewritten
        };
        conn.execute_batch(&replace(
            r#"(?i)^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:"[^"]+"|[^\s(]+)"#,
            &identity,
            &format!("CREATE TABLE {temporary}"),
        )?)?;
        let fields = query(conn, &format!("PRAGMA table_info({table})"), &[])?;
        let columns = (0..fields.len())
            .filter_map(|i| fields.value(i, "name").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(",");
        conn.execute_batch(&if table == "memory_head_entries" { format!("INSERT INTO {temporary}(id,{columns}) SELECT lower(hex(randomblob(16))),{columns} FROM {table}") } else { format!("INSERT INTO {temporary}({columns}) SELECT {columns} FROM {table}") })?;
        conn.execute_batch(&format!(r###"DROP TABLE {table}"###))?;
        conn.execute_batch(&format!(r###"ALTER TABLE {temporary} RENAME TO {table}"###))?;

        for i in 0..objects.len() {
            if let Some(sql) = objects.value(i, "sql").and_then(Value::as_str) {
                conn.execute_batch(sql)?;
            }
        }
        conn.execute_batch(&format!(
            r###"CREATE UNIQUE INDEX {index} ON {table}({key})"###
        ))?;
    }
    Ok(())
}

fn rebuild_partition(
    conn: &mut dyn Connection,
    table: &str,
    key: &str,
    index: &str,
    progress: bool,
) -> Result<()> {
    if object_exists(conn, index)? {
        return Ok(());
    }
    if !progress
        && query(conn, "PRAGMA foreign_keys", &[])?
            .first("foreign_keys")
            .and_then(Value::as_i64)
            == Some(1)
    {
        return Err(Error::Invalid(
            "Migration 179 requires foreign keys disabled before its transaction".into(),
        ));
    }
    let original = definition(conn, table)?.ok_or_else(|| {
        Error::Invalid(format!(
            "Missing {} table: {table}",
            if progress {
                "evidence progress"
            } else {
                "ontology"
            }
        ))
    })?;
    let attached = query(
        conn,
        "SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL",
        &[table.into()],
    )?;
    let fields = query(conn, &format!("PRAGMA table_info({table})"), &[])?;
    let mut names = Vec::new();
    for i in 0..fields.len() {
        let name = fields
            .value(i, "name")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                Error::Invalid(format!(
                    "Invalid {} column",
                    if progress {
                        "evidence progress"
                    } else {
                        "ontology"
                    }
                ))
            })?;
        names.push(format!("\"{}\"", name.replace('"', "\"\"")));
    }
    let columns = names.join(",");
    let replacement = format!("{table}_v179");
    let schema = replace(
        r#"(?i)^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)"#,
        &original,
        &format!("CREATE TABLE {replacement}"),
    )?;
    let schema = if progress {
        replace(
            r"(?i),\s*PRIMARY KEY\s*\([^)]*\)",
            &schema,
            ", compartment_id INTEGER",
        )?
    } else {
        replace(
            r"(?i),\s*UNIQUE\s*\(\s*(?:agent_id\s*,\s*name|entity_id\s*,\s*canonical_name)\s*\)",
            &schema,
            "",
        )?
    };
    if schema == original {
        return Err(Error::Invalid(
            if progress {
                "Evidence progress key was not replaced"
            } else {
                "Ontology partition key was not replaced"
            }
            .into(),
        ));
    }
    let legacy = query(conn, "PRAGMA legacy_alter_table", &[])?
        .first("legacy_alter_table")
        .and_then(Value::as_i64);
    conn.execute_batch("PRAGMA legacy_alter_table=ON")?;
    let result = (|| -> Result<()> {
        conn.execute_batch(&schema)?;
        conn.execute_batch(&format!(r###"INSERT INTO {replacement}(rowid,{columns}) SELECT rowid,{columns} FROM {table}; DROP TABLE {table}; ALTER TABLE {replacement} RENAME TO {table};"###))?;
        Ok(())
    })();
    if legacy != Some(1) {
        conn.execute_batch("PRAGMA legacy_alter_table=OFF")?;
    }
    result?;
    for i in 0..attached.len() {
        if let Some(sql) = attached.value(i, "sql").and_then(Value::as_str) {
            conn.execute_batch(sql)?;
        }
    }
    if progress {
        conn.execute_batch(&format!(r###"CREATE UNIQUE INDEX {index} ON {table}({key},COALESCE(compartment_id,0)); CREATE INDEX idx_{table}_label ON {table}(agent_id,compartment_id);"###))?;
    } else {
        let filter = if table == "entities" {
            " WHERE person_user_id IS NULL"
        } else {
            ""
        };
        conn.execute_batch(&format!(r###"CREATE UNIQUE INDEX {index} ON {table}({key},COALESCE(compartment_id,0)){filter};"###))?;
    }
    Ok(())
}

fn partition_evidence_progress(conn: &mut dyn Connection) -> Result<()> {
    for (table, key) in [
        (
            "dreaming_evidence_consumption",
            "agent_id,source_kind,source_id,source_captured_at,source_entry_id,source_revision",
        ),
        (
            "dreaming_evidence_reviews",
            "agent_id,source_kind,source_id,source_captured_at,source_entry_id,source_revision",
        ),
        (
            "dreaming_evidence_exclusions",
            "agent_id,source_kind,source_id",
        ),
    ] {
        rebuild_partition(conn, table, key, &format!("idx_{table}_partition"), true)?;
    }
    Ok(())
}

fn partition_ontology_keys(conn: &mut dyn Connection) -> Result<()> {
    let index = query(
        conn,
        "SELECT sql FROM sqlite_master WHERE name='idx_entity_deps_unique'",
        &[],
    )?;
    if !index
        .first("sql")
        .and_then(Value::as_str)
        .is_some_and(|s| s.contains("compartment_id"))
    {
        conn.execute_batch(r###"DROP INDEX IF EXISTS idx_entity_deps_unique; CREATE UNIQUE INDEX idx_entity_deps_unique ON entity_dependencies(source_entity_id,target_entity_id,dependency_type,agent_id,COALESCE(compartment_id,0));"###)?;
    }
    for (table, key, index) in [
        ("entities", "agent_id,name", "idx_entities_partition_name"),
        (
            "entity_aspects",
            "entity_id,canonical_name",
            "idx_entity_aspects_partition_name",
        ),
    ] {
        rebuild_partition(conn, table, key, index, false)?;
    }
    let index = query(
        conn,
        "SELECT sql FROM sqlite_master WHERE name='idx_entities_partition_name'",
        &[],
    )?;
    if !index
        .first("sql")
        .and_then(Value::as_str)
        .is_some_and(|s| s.contains("WHERE person_user_id IS NULL"))
    {
        conn.execute_batch(r###"DROP INDEX IF EXISTS idx_entities_partition_name; CREATE UNIQUE INDEX idx_entities_partition_name ON entities(agent_id,name,COALESCE(compartment_id,0)) WHERE person_user_id IS NULL;"###)?;
    }
    Ok(())
}
fn person_projection(scope: &str) -> String {
    format!(
        r###"
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE {scope}
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE {scope})
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	"###
    )
}
fn install_person_identity_owner(conn: &mut dyn Connection) -> Result<()> {
    conn.execute_batch(
        r###"CREATE VIEW IF NOT EXISTS person_identity_grants AS
		SELECT a.id AS agent_id,u.id AS user_id,u.display_name || ' (' || u.username || ')' AS name
		FROM agents a JOIN users u ON u.status='active'
		WHERE a.archived_at IS NULL AND (
			a.kind='organization' OR (a.kind='personal' AND a.owner_user_id=u.id)
			OR (a.kind='team' AND EXISTS(SELECT 1 FROM group_members m JOIN groups g ON g.id=m.group_id
				WHERE m.user_id=u.id AND m.group_id=a.owner_group_id))
			OR (a.kind='legacy' AND (u.role='admin' OR EXISTS(SELECT 1 FROM api_keys k
				WHERE k.user_id=u.id AND k.agent_id=a.id AND k.revoked_at IS NULL
				AND (k.expires_at IS NULL OR k.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')))))
		)"###,
    )?;
    if !object_exists(conn, "identity_person_users_insert")? {
        conn.execute_batch(r###"DELETE FROM evidence_citations WHERE derived_kind='entity' AND derived_id IN (SELECT id FROM entities WHERE person_user_id IS NOT NULL);
			UPDATE entities SET compartment_id=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
			name=COALESCE((SELECT display_name || ' (' || username || ')' FROM users WHERE id=person_user_id),'Unknown user (' || person_user_id || ')'),
			canonical_name='person:' || person_user_id,entity_type='person',description=NULL,embedding=NULL,mentions=0,
			pinned=0,pinned_at=NULL,last_synthesized_at=NULL,community_id=NULL,source_id=NULL,source_kind=NULL,source_path=NULL,source_root=NULL
			WHERE person_user_id IS NOT NULL;"###)?;
    }
    conn.execute_batch(&person_projection("1"))?;
    for (table, key, predicate, columns) in [
        (
            "users",
            "id",
            "user_id",
            "id,username,display_name,role,status",
        ),
        (
            "agents",
            "id",
            "agent_id",
            "id,kind,owner_user_id,owner_group_id,archived_at",
        ),
        ("group_members", "user_id", "user_id", "group_id,user_id"),
        (
            "api_keys",
            "user_id",
            "user_id",
            "user_id,agent_id,revoked_at,expires_at",
        ),
        (
            "groups",
            "id",
            "agent_id IN (SELECT id FROM agents WHERE owner_group_id",
            "id",
        ),
    ] {
        for operation in ["INSERT", "UPDATE", "DELETE"] {
            let refs = match operation {
                "INSERT" => format!("NEW.{key}"),
                "DELETE" => format!("OLD.{key}"),
                _ => format!("NEW.{key},OLD.{key}"),
            };
            let scope = format!(
                "{predicate} IN ({refs}){}",
                if table == "groups" { ")" } else { "" }
            );
            if operation == "UPDATE" {
                conn.execute_batch(&format!(
                    r###"DROP TRIGGER IF EXISTS identity_person_{table}_update"###
                ))?;
            }
            let suffix = operation.to_lowercase();
            let update = if operation == "UPDATE" {
                format!(" OF {columns}")
            } else {
                String::new()
            };
            let project = person_projection(&scope);
            conn.execute_batch(&format!("CREATE TRIGGER IF NOT EXISTS identity_person_{table}_{suffix} AFTER {operation}{update} ON {table} BEGIN {project} END;"))?;
        }
    }
    Ok(())
}

fn upgrade_dreaming_children(conn: &mut dyn Connection, now: &str) -> Result<()> {
    let now = Value::Text(now.to_owned());
    let regex = regex::Regex::new(r"child\.(\w+)").map_err(|e| Error::Invalid(e.to_string()))?;
    for (table, parents) in [
        (
            "memory_entity_mentions",
            "SELECT agent_id,compartment_id FROM memories WHERE id=child.memory_id UNION ALL SELECT agent_id,compartment_id FROM entities WHERE id=child.entity_id",
        ),
        (
            "derived_memory_sources",
            "SELECT agent_id,compartment_id FROM memories WHERE id=child.derived_memory_id UNION ALL SELECT agent_id,compartment_id FROM memories WHERE child.source_kind='memory' AND id=child.source_id UNION ALL SELECT agent_id,compartment_id FROM entity_attributes WHERE child.source_kind='ontology_claim' AND id=child.source_id",
        ),
        (
            "memory_history",
            "SELECT agent_id,compartment_id FROM memories WHERE id=child.memory_id",
        ),
        (
            "relations",
            "SELECT agent_id,compartment_id FROM entities WHERE id=child.source_entity_id OR id=child.target_entity_id",
        ),
    ] {
        let fields = columns(conn, table)?;
        let needs_label = !fields.contains("compartment_id");
        if needs_label {
            conn.execute_batch(&format!(r###"ALTER TABLE {table} ADD COLUMN compartment_id INTEGER REFERENCES compartments(id)"###))?;
        }
        if !fields.contains("agent_id") {
            conn.execute_batch(&format!(
                r###"ALTER TABLE {table} ADD COLUMN agent_id TEXT"###
            ))?;
        }
        if !fields.contains("dreaming_pass_id") {
            conn.execute_batch(&format!(
                r###"ALTER TABLE {table} ADD COLUMN dreaming_pass_id TEXT"###
            ))?;
        }
        if needs_label {
            let references = regex
                .captures_iter(parents)
                .filter_map(|c| c.get(1).map(|s| s.as_str().to_owned()))
                .collect::<Vec<_>>();
            let parent_sql = regex.replace_all(parents, "?").into_owned();
            let mut cursor = 0;
            loop {
                let rows = query(
                    conn,
                    &format!(
                        "SELECT child.*,child.rowid AS child_rowid FROM {table} child NOT INDEXED WHERE child.rowid>? ORDER BY child.rowid LIMIT 256"
                    ),
                    &[cursor.into()],
                )?;
                if rows.is_empty() {
                    break;
                }
                for i in 0..rows.len() {
                    cursor = rows
                        .value(i, "child_rowid")
                        .and_then(Value::as_i64)
                        .ok_or_else(|| Error::Invalid("Invalid Dreaming child cursor".into()))?;
                    let args = references
                        .iter()
                        .map(|c| rows.value(i, c).cloned().unwrap_or(Value::Null))
                        .collect::<Vec<_>>();
                    let inherited = query(conn, &parent_sql, &args)?;
                    let agents = (0..inherited.len())
                        .filter_map(|i| inherited.value(i, "agent_id").and_then(Value::as_str))
                        .collect::<BTreeSet<_>>();
                    let mut labels = Vec::new();
                    for i in 0..inherited.len() {
                        let members = query(
                            conn,
                            "SELECT classification_id FROM compartment_members WHERE compartment_id=?",
                            &[inherited
                                .value(i, "compartment_id")
                                .cloned()
                                .unwrap_or(Value::Null)],
                        )?;
                        labels.extend((0..members.len()).filter_map(|i| {
                            members
                                .value(i, "classification_id")
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                        }));
                    }
                    let label = compartment_for(conn, &labels, now.as_str().unwrap_or(""))?;
                    run(
                        conn,
                        &format!(
                            "UPDATE {table} SET agent_id=COALESCE(agent_id,?),compartment_id=? WHERE rowid=?"
                        ),
                        &[
                            if agents.len() == 1 {
                                agents.first().copied().into()
                            } else {
                                Value::Null
                            },
                            label.into(),
                            cursor.into(),
                        ],
                    )?;
                }
            }
        }
        conn.execute_batch(&format!(r###"CREATE INDEX IF NOT EXISTS idx_{table}_compartment ON {table}(agent_id,compartment_id)"###))?;
    }
    Ok(())
}

fn partition_memory_heads(conn: &mut dyn Connection) -> Result<()> {
    if !object_exists(conn, "idx_memory_head_revisions_partition")? {
        conn.execute_batch(r###"
			CREATE TABLE memory_head_revisions_v179 (
				id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, revision INTEGER NOT NULL,
				content TEXT NOT NULL, content_hash TEXT NOT NULL, rendered_token_count INTEGER NOT NULL,
				pass_id TEXT NOT NULL, base_revision INTEGER NOT NULL, base_hash TEXT NOT NULL, created_at TEXT NOT NULL,
				entry_id TEXT, entry_text TEXT, operation TEXT, source_refs_json TEXT, supporting_quotes_json TEXT,
				compartment_id INTEGER, is_current INTEGER NOT NULL DEFAULT 1
			);
			INSERT INTO memory_head_revisions_v179 SELECT id,agent_id,revision,content,content_hash,rendered_token_count,
				pass_id,base_revision,base_hash,created_at,entry_id,entry_text,operation,source_refs_json,supporting_quotes_json,compartment_id,
				CASE WHEN revision = (SELECT MAX(latest.revision) FROM memory_head_revisions latest
					WHERE latest.agent_id=memory_head_revisions.agent_id
					AND latest.compartment_id IS memory_head_revisions.compartment_id) THEN 1 ELSE 0 END
				FROM memory_head_revisions;
			DROP TABLE memory_head_revisions;
			ALTER TABLE memory_head_revisions_v179 RENAME TO memory_head_revisions;
			CREATE UNIQUE INDEX idx_memory_head_revisions_partition ON memory_head_revisions(agent_id,COALESCE(compartment_id,0),revision);
			CREATE INDEX idx_memory_head_revisions_agent ON memory_head_revisions(agent_id,compartment_id,revision DESC);
			CREATE INDEX idx_memory_head_revisions_content_hash ON memory_head_revisions(content_hash);
			CREATE UNIQUE INDEX idx_memory_head_revisions_entry ON memory_head_revisions(agent_id,COALESCE(compartment_id,0),revision,entry_id);
			CREATE TABLE memory_head_revision_entries_v179 (
				agent_id TEXT NOT NULL, revision INTEGER NOT NULL, entry_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
				operation TEXT NOT NULL CHECK(operation IN ('add','update','remove','retain')), provenance_json TEXT NOT NULL,
				compartment_id INTEGER, pass_id TEXT, revision_id TEXT
			);
			INSERT INTO memory_head_revision_entries_v179 SELECT e.agent_id,e.revision,e.entry_id,e.ordinal,e.operation,e.provenance_json,e.compartment_id,r.pass_id,r.id
				FROM memory_head_revision_entries e LEFT JOIN memory_head_revisions r ON r.agent_id=e.agent_id AND r.revision=e.revision AND r.compartment_id IS e.compartment_id;
			DROP TABLE memory_head_revision_entries;
			ALTER TABLE memory_head_revision_entries_v179 RENAME TO memory_head_revision_entries;
			CREATE UNIQUE INDEX idx_memory_head_revision_entries_partition ON memory_head_revision_entries(agent_id,COALESCE(compartment_id,0),revision,entry_id);
			CREATE UNIQUE INDEX idx_memory_head_revision_entries_ordinal ON memory_head_revision_entries(agent_id,COALESCE(compartment_id,0),revision,ordinal);
			CREATE INDEX idx_memory_head_revision_entries_entry ON memory_head_revision_entries(agent_id,entry_id,compartment_id,revision DESC);
			CREATE TABLE memory_head_publications_v179 (
				agent_id TEXT NOT NULL, revision INTEGER NOT NULL, revision_id TEXT NOT NULL,
				status TEXT NOT NULL CHECK(status IN ('pending','completed')), created_at TEXT NOT NULL, completed_at TEXT, compartment_id INTEGER,
				UNIQUE(agent_id,revision_id)
			);
			INSERT INTO memory_head_publications_v179 SELECT agent_id,revision,revision_id,status,created_at,completed_at,compartment_id FROM memory_head_publications;
			DROP TABLE memory_head_publications;
			ALTER TABLE memory_head_publications_v179 RENAME TO memory_head_publications;
			CREATE UNIQUE INDEX idx_memory_head_publications_partition ON memory_head_publications(agent_id,COALESCE(compartment_id,0),revision);
			CREATE INDEX idx_memory_head_publications_pending ON memory_head_publications(agent_id,compartment_id,status,revision DESC);
		"###)?;
    }
    conn.execute_batch(r###"UPDATE memory_head_revisions SET is_current=0 WHERE EXISTS (
		SELECT 1 FROM memory_head_revisions newer WHERE newer.agent_id=memory_head_revisions.agent_id
		AND newer.compartment_id IS memory_head_revisions.compartment_id AND newer.revision>memory_head_revisions.revision
	);"###)?;
    if !columns(conn, "memory_head_entries")?.contains("pass_id") {
        conn.execute_batch(r###"ALTER TABLE memory_head_entries ADD COLUMN pass_id TEXT"###)?;
    }
    conn.execute_batch(r###"
		DROP TRIGGER IF EXISTS dreaming_passes_head_fence_ai;
		CREATE TRIGGER dreaming_passes_head_fence_ai AFTER INSERT ON dreaming_passes WHEN NEW.mode = 'incremental-content' BEGIN
			INSERT OR IGNORE INTO memory_md_heads(agent_id,content,content_hash,revision,updated_at,is_current)
				SELECT NEW.agent_id,'','',0,datetime('now'),0 WHERE NEW.compartment_id IS NULL;
			UPDATE dreaming_passes SET head_base_revision = CASE WHEN NEW.compartment_id IS NULL
				THEN (SELECT revision FROM memory_md_heads WHERE agent_id=NEW.agent_id)
				ELSE COALESCE((SELECT MAX(revision) FROM memory_head_revisions WHERE agent_id=NEW.agent_id AND compartment_id IS NEW.compartment_id),0) END WHERE id=NEW.id;
		END;
	"###)?;

    for table in [
        "memories",
        "memory_artifacts",
        "session_transcripts",
        "session_summaries",
    ] {
        for operation in ["UPDATE", "DELETE"] {
            install_head_freshness_trigger(conn, table, operation)?;
        }
    }
    Ok(())
}

pub(in crate::migrations) fn install_head_freshness_trigger(
    conn: &mut dyn Connection,
    table: &str,
    operation: &str,
) -> Result<()> {
    let fields = columns(conn, table)?;
    let content_changed = match table {
        "memories" => {
            "OLD.content IS NOT NEW.content OR OLD.superseded_by IS NOT NEW.superseded_by OR OLD.stale_at IS NOT NEW.stale_at OR OLD.is_deleted IS NOT NEW.is_deleted OR OLD.visibility IS NOT NEW.visibility OR OLD.scope IS NOT NEW.scope OR OLD.memory_kind IS NOT NEW.memory_kind"
        }
        "memory_artifacts" if fields.contains("copy_kept") => {
            "OLD.is_deleted IS NOT NEW.is_deleted OR (OLD.ended_at IS NOT NULL AND ((OLD.content IS NOT NEW.content AND NOT (OLD.source_kind='transcript' AND NEW.source_kind='transcript' AND NEW.content='')) OR NEW.ended_at IS NULL))"
        }
        "memory_artifacts" => {
            "OLD.is_deleted IS NOT NEW.is_deleted OR (OLD.ended_at IS NOT NULL AND (OLD.content IS NOT NEW.content OR NEW.ended_at IS NULL))"
        }
        "session_transcripts" if fields.contains("turn_storage") => {
            "(OLD.completed_at IS NOT NULL AND (NEW.completed_at IS NULL OR (NEW.turn_storage=2 AND OLD.turn_storage<>2) OR CASE WHEN OLD.turn_storage=0 AND NEW.turn_storage=0 THEN OLD.content IS NOT NEW.content ELSE NEW.turn_storage=1 AND OLD.content_hash IS NOT NEW.content_hash END))"
        }
        "session_transcripts" => {
            "(OLD.completed_at IS NOT NULL AND (OLD.content IS NOT NEW.content OR NEW.completed_at IS NULL))"
        }
        _ if fields.contains("copy_kept") => {
            "((OLD.content IS NOT NEW.content AND NOT (OLD.source_type IS 'transcript' AND NEW.source_type IS 'transcript' AND NEW.content='')) OR OLD.source_ref IS NOT NEW.source_ref OR OLD.source_type IS NOT NEW.source_type OR OLD.depth IS NOT NEW.depth)"
        }
        _ => {
            "(OLD.content IS NOT NEW.content OR OLD.source_ref IS NOT NEW.source_ref OR OLD.source_type IS NOT NEW.source_type OR OLD.depth IS NOT NEW.depth)"
        }
    };
    let subset = |row: &str, label: &str| {
        format!(
            "({row}.compartment_id IS NULL OR ({label} IS NOT NULL AND NOT EXISTS (\n SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id={row}.compartment_id AND NOT EXISTS (\n SELECT 1 FROM compartment_members audience WHERE audience.compartment_id={label} AND audience.classification_id=evidence.classification_id))))"
        )
    };
    let update = operation == "UPDATE";
    let suffix = if update { "au" } else { "ad" };
    let agents = if update {
        "(OLD.agent_id,NEW.agent_id)"
    } else {
        "(OLD.agent_id)"
    };
    let global_memory = if update {
        "(COALESCE(OLD.visibility,'global')='global' OR COALESCE(NEW.visibility,'global')='global')"
    } else {
        "COALESCE(OLD.visibility,'global')='global'"
    };
    let public_agents = if table == "memories" {
        format!(
            "(agent_id IN {agents} OR ({global_memory} AND (agent_id IN (SELECT id FROM agents WHERE read_policy='shared') OR agent_id IN (SELECT id FROM agents WHERE read_policy='group' AND policy_group IN (SELECT policy_group FROM agents WHERE id IN {agents})))) )"
        )
    } else {
        format!("agent_id IN {agents}")
    };
    let visible = if update {
        "(OLD.compartment_id IS NULL OR NEW.compartment_id IS NULL)"
    } else {
        "OLD.compartment_id IS NULL"
    };
    let visibility = |label: &str| {
        if update {
            format!("({} OR {})", subset("OLD", label), subset("NEW", label))
        } else {
            subset("OLD", label)
        }
    };
    let revision_visible = visibility("memory_head_revisions.compartment_id");
    let pass_visible = visibility("dreaming_passes.compartment_id");
    let changed = if update {
        format!(
            " WHEN {} (OLD.agent_id IS NOT NEW.agent_id OR OLD.compartment_id IS NOT NEW.compartment_id OR {content_changed})",
            if table == "session_summaries" {
                "(OLD.depth=0 OR NEW.depth=0) AND"
            } else {
                ""
            }
        )
    } else if table == "session_summaries" {
        " WHEN OLD.depth=0".into()
    } else {
        String::new()
    };
    conn.execute_batch(&format!(r###"DROP TRIGGER IF EXISTS {table}_head_freshness_{suffix};
				CREATE TRIGGER {table}_head_freshness_{suffix} AFTER {operation} ON {table}{changed} BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE {public_agents} AND {visible};
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN {agents} AND {revision_visible};
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN {agents} AND {pass_visible};
				END;"###))
}
