use crate::compartments::{columns, compartment_for, query, run};
use crate::{Connection, Result};
use crate::{Error, Value};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[],
    indexes: &[
        "idx_cold_author_compartment",
        "idx_transcript_conversation_identity",
    ],
    columns: &[
        super::ColumnArtifact {
            table: "memories_cold",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memories_cold",
            column: "author_user_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "memories_cold",
            column: "provenance_resolved",
            optional: false,
        },
    ],
};

pub(super) fn up(conn: &mut dyn Connection) -> Result<()> {
    let cold = columns(conn, "memories_cold")?;
    for (name, definition) in [
        ("compartment_id", "INTEGER REFERENCES compartments(id)"),
        ("author_user_id", "TEXT"),
        ("provenance_resolved", "INTEGER NOT NULL DEFAULT 0"),
    ] {
        if !cold.contains(name) {
            conn.execute_batch(&format!(
                "ALTER TABLE memories_cold ADD COLUMN {name} {definition}"
            ))?;
        }
    }
    let now = query(conn, "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') now", &[])?
        .first("now")
        .cloned()
        .unwrap_or(Value::Null);
    let mut cursor = 0;
    loop {
        let rows = query(
            conn,
            "SELECT rowid AS cursor,memory_id,agent_id,original_row_json FROM memories_cold WHERE rowid>? AND provenance_resolved=0 ORDER BY rowid LIMIT 256",
            &[cursor.into()],
        )?;
        if rows.is_empty() {
            break;
        }
        for i in 0..rows.len() {
            cursor = rows
                .value(i, "cursor")
                .and_then(Value::as_i64)
                .ok_or_else(|| Error::Invalid("cold_provenance_cursor_invalid".into()))?;
            let parent = query(
                conn,
                "SELECT agent_id,compartment_id,author_user_id FROM memories WHERE id=? LIMIT 2",
                &[rows.value(i, "memory_id").cloned().unwrap_or(Value::Null)],
            )?;
            let snapshot = if let Some(json) =
                rows.value(i, "original_row_json").and_then(Value::as_str)
            {
                query(
                    conn,
                    "SELECT json_extract(?,'$.agent_id') AS agent_id,json_extract(?,'$.compartment_id') AS compartment_id,json_extract(?,'$.author_user_id') AS author_user_id WHERE json_valid(?)",
                    &[json.into(), json.into(), json.into(), json.into()],
                )?
            } else {
                Default::default()
            };
            let provenance = if parent.len() == 1 {
                &parent
            } else {
                &snapshot
            };
            let Some(agent) = provenance
                .first("agent_id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if rows.value(i, "agent_id") != Some(&agent.into()) {
                continue;
            }
            let c = provenance.first("compartment_id");
            if c != Some(&Value::Null)
                && (c.and_then(Value::as_i64).is_none()
                    || query(
                        conn,
                        "SELECT 1 FROM compartments WHERE id=?",
                        &[c.cloned().unwrap_or(Value::Null)],
                    )?
                    .is_empty())
            {
                continue;
            }
            if snapshot
                .first("agent_id")
                .and_then(Value::as_str)
                .is_some_and(|s| s != agent)
            {
                continue;
            }
            let mut labels = Vec::new();
            let mut valid = true;
            for source in [provenance, &snapshot] {
                if source.is_empty() || source.first("compartment_id") == Some(&Value::Null) {
                    continue;
                }
                let c = source.first("compartment_id");
                if c.and_then(Value::as_i64).is_none()
                    || query(
                        conn,
                        "SELECT 1 FROM compartments WHERE id=?",
                        &[c.cloned().unwrap_or(Value::Null)],
                    )?
                    .is_empty()
                {
                    valid = false;
                    break;
                }
                let members = query(
                    conn,
                    "SELECT classification_id FROM compartment_members WHERE compartment_id=?",
                    &[c.cloned().unwrap_or(Value::Null)],
                )?;
                for i in 0..members.len() {
                    labels.push(
                        members
                            .value(i, "classification_id")
                            .and_then(Value::as_str)
                            .ok_or_else(|| Error::Invalid("cold_provenance_label_invalid".into()))?
                            .to_owned(),
                    );
                }
            }
            if !valid {
                continue;
            }
            let c = compartment_for(conn, &labels, now.as_str().unwrap_or(""))?;
            run(
                conn,
                "UPDATE memories_cold SET agent_id=?,compartment_id=?,author_user_id=?,provenance_resolved=1 WHERE rowid=?",
                &[
                    agent.into(),
                    c.into(),
                    provenance
                        .first("author_user_id")
                        .cloned()
                        .unwrap_or(Value::Null),
                    cursor.into(),
                ],
            )?;
        }
    }
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_cold_author_compartment ON memories_cold(author_user_id,agent_id,compartment_id)"###)?;
    if !columns(conn, "transcript_import_conversations")?.contains("compartment_id") {
        conn.execute_batch(r###"ALTER TABLE transcript_import_conversations RENAME TO transcript_import_conversations_legacy;
		CREATE TABLE transcript_import_conversations (
			agent_id TEXT NOT NULL, external_identity TEXT NOT NULL, canonical_key TEXT NOT NULL,
			conversation_fingerprint TEXT NOT NULL, canonical_id TEXT NOT NULL, owner_source_id TEXT NOT NULL,
			owner_record_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('committing','committed','removed')),
			content_hash TEXT NOT NULL,harness TEXT NOT NULL,timestamp TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),updated_at TEXT NOT NULL DEFAULT (datetime('now')),
			compartment_id INTEGER REFERENCES compartments(id), PRIMARY KEY(agent_id,canonical_key)
		);
		INSERT INTO transcript_import_conversations SELECT c.*,COALESCE((SELECT t.compartment_id FROM session_transcripts t WHERE t.agent_id=c.agent_id AND t.session_key=c.canonical_key),(SELECT r.compartment_id FROM import_content_registry r WHERE r.agent_id=c.agent_id AND r.source_id=c.owner_source_id)) FROM transcript_import_conversations_legacy c;
		DROP TABLE transcript_import_conversations_legacy;
		CREATE INDEX idx_transcript_import_conversations_source ON transcript_import_conversations(agent_id,owner_source_id);
		CREATE INDEX idx_transcript_import_harness ON transcript_import_conversations(agent_id,harness);"###)?;
    }
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_transcript_conversation_identity ON transcript_import_conversations(agent_id,external_identity,COALESCE(compartment_id,0))"###)?;
    conn.execute_batch(r###"CREATE TRIGGER IF NOT EXISTS transcript_import_compartment_update AFTER UPDATE OF compartment_id ON session_transcripts BEGIN
		UPDATE transcript_import_conversations SET compartment_id=NEW.compartment_id WHERE agent_id=NEW.agent_id AND canonical_key=NEW.session_key;
	END;"###)?;

    Ok(())
}
