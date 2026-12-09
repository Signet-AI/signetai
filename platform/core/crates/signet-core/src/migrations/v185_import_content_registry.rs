use crate::compartments::{CompartmentWriteScope, compartment_for_write, query, run};
use crate::{Connection, Result};
use crate::{Error, Value};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &["import_content_registry"],
    indexes: &[
        "idx_import_content_registry_lookup",
        "idx_import_content_registry_author",
    ],
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection) -> Result<()> {
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS import_content_registry (
		agent_id TEXT NOT NULL,
		source_id TEXT NOT NULL,
		content_hash TEXT NOT NULL CHECK(length(content_hash)=64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
		compartment_id INTEGER REFERENCES compartments(id),
		author_user_id TEXT,
		author_credential TEXT NOT NULL,
		created_at TEXT NOT NULL DEFAULT (datetime('now')),
		PRIMARY KEY(agent_id,source_id)
	);
	CREATE INDEX IF NOT EXISTS idx_import_content_registry_lookup ON import_content_registry(agent_id,content_hash,compartment_id);
	CREATE INDEX IF NOT EXISTS idx_import_content_registry_author ON import_content_registry(author_user_id,agent_id,content_hash);"###)?;
    conn.execute_batch(r###"CREATE TEMP TABLE _legacy_import_registry AS SELECT f.agent_id,f.source_id,f.content_hash,j.author_user_id,j.author_credential,j.created_at FROM source_import_files f JOIN source_import_jobs j ON j.id=f.job_id AND j.agent_id=f.agent_id WHERE f.source_id NOT LIKE 'reserved:%' AND length(f.content_hash)=64 AND f.content_hash NOT GLOB '*[^0-9a-f]*'
		UNION ALL SELECT a.agent_id,a.source_id,a.source_external_id AS content_hash,a.author_user_id,COALESCE((SELECT j.author_credential FROM document_import_jobs j WHERE j.source_id=a.source_id AND j.agent_id=a.agent_id),'system') AS author_credential,a.captured_at AS created_at FROM memory_artifacts a WHERE a.source_kind LIKE 'source_import_%' AND a.source_id IS NOT NULL AND length(a.source_external_id)=64 AND a.source_external_id NOT GLOB '*[^0-9a-f]*' ORDER BY created_at ASC"###)?;

    let now = query(conn, "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now') now", &[])?
        .first("now")
        .cloned()
        .unwrap_or(Value::Null);
    let result = (|| -> Result<()> {
        let mut cursor = 0;
        loop {
            let rows = query(
                conn,
                "SELECT rowid AS cursor,* FROM _legacy_import_registry WHERE rowid>? ORDER BY rowid LIMIT 256",
                &[cursor.into()],
            )?;
            if rows.is_empty() {
                break;
            }
            for i in 0..rows.len() {
                cursor = rows
                    .value(i, "cursor")
                    .and_then(Value::as_i64)
                    .ok_or_else(|| Error::Invalid("Invalid import registry cursor".into()))?;
                let agent = rows
                    .value(i, "agent_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| Error::Invalid("Invalid imported source identity".into()))?;
                let source = rows
                    .value(i, "source_id")
                    .and_then(Value::as_str)
                    .ok_or_else(|| Error::Invalid("Invalid imported source identity".into()))?;
                let hash = rows
                    .value(i, "content_hash")
                    .and_then(Value::as_str)
                    .ok_or_else(|| Error::Invalid("Invalid imported source identity".into()))?;
                let compartment = compartment_for_write(
                    conn,
                    &CompartmentWriteScope {
                        agent_id: agent,
                        source_id: Some(source),
                        ..Default::default()
                    },
                    now.as_str().unwrap_or(""),
                )?;
                run(
                    conn,
                    "INSERT OR IGNORE INTO import_content_registry(agent_id,source_id,content_hash,compartment_id,author_user_id,author_credential,created_at) VALUES(?,?,?,?,?,?,?)",
                    &[
                        agent.into(),
                        source.into(),
                        hash.into(),
                        compartment.into(),
                        rows.value(i, "author_user_id")
                            .cloned()
                            .unwrap_or(Value::Null),
                        rows.value(i, "author_credential")
                            .and_then(Value::as_str)
                            .unwrap_or("system")
                            .into(),
                        rows.value(i, "created_at").cloned().unwrap_or(Value::Null),
                    ],
                )?;
            }
        }
        Ok(())
    })();
    conn.execute_batch(r###"DROP TABLE _legacy_import_registry"###)?;
    result?;
    Ok(())
}
