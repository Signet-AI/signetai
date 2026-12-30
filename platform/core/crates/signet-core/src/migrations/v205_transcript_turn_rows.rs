use super::range_c::v179_dreaming_evidence_leases::install_head_freshness_trigger;
use crate::compartments::{
    TURNS_FTS, columns, exists, initialize_fts_partition_repairs, install_compartment_fts,
    install_fts_admission_triggers, query, run,
};
use crate::{Connection, Result, Value};

const HEAD: &str = "session_transcripts";
const TURNS: &str = "session_transcript_turns";
const COPIES: [&str; 2] = ["memory_artifacts", "session_summaries"];
const COPIES_FTS: &str = "memory_artifacts_fts";
const ERROR: &str = "A newer Signet wrote this session. Update Signet to change it.";
const NO_TEXT_SHA256: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[TURNS, TURNS_FTS],
    indexes: &[
        "idx_session_transcript_turns_position",
        "idx_session_transcript_turns_keys",
        "idx_session_transcript_turns_revision",
        "idx_session_transcript_turns_retired",
        "idx_session_transcripts_text",
        "idx_memory_artifacts_transcript_session",
        "idx_memory_artifacts_transcript_text",
        "idx_session_summaries_transcript_text",
    ],
    verify: None,
    columns: &[
        super::ColumnArtifact {
            table: HEAD,
            column: "turn_storage",
            optional: false,
        },
        super::ColumnArtifact {
            table: HEAD,
            column: "turn_revision",
            optional: false,
        },
        super::ColumnArtifact {
            table: HEAD,
            column: "turn_staging",
            optional: false,
        },
        super::ColumnArtifact {
            table: HEAD,
            column: "turn_canceled",
            optional: false,
        },
        super::ColumnArtifact {
            table: HEAD,
            column: "turn_count",
            optional: false,
        },
        super::ColumnArtifact {
            table: HEAD,
            column: "content_bytes",
            optional: false,
        },
        super::ColumnArtifact {
            table: HEAD,
            column: "turn_indexed_revision",
            optional: false,
        },
        super::ColumnArtifact {
            table: HEAD,
            column: "turn_indexed_part",
            optional: false,
        },
        super::ColumnArtifact {
            table: COPIES[0],
            column: "copy_kept",
            optional: false,
        },
        super::ColumnArtifact {
            table: COPIES[1],
            column: "copy_kept",
            optional: false,
        },
    ],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &super::Context) -> Result<()> {
    let fields = columns(conn, HEAD)?;
    for field in ARTIFACTS.columns.iter().filter(|field| field.table == HEAD) {
        if !fields.contains(field.column) {
            let declaration = if field.column == "turn_staging" {
                "TEXT"
            } else {
                "INTEGER NOT NULL DEFAULT 0"
            };
            conn.execute_batch(&format!(
                "ALTER TABLE {HEAD} ADD COLUMN {} {declaration}",
                field.column
            ))?;
        }
    }
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS session_transcript_turns (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            agent_id TEXT NOT NULL,
            session_key TEXT NOT NULL,
            position BLOB NOT NULL CHECK(typeof(position)='blob' AND length(position)>0 AND substr(position,-1)<>x'00'),
            revision INTEGER NOT NULL,
            retired INTEGER CHECK(retired>revision),
            part INTEGER NOT NULL DEFAULT 0,
            role TEXT CHECK(role IN ('user','assistant','unknown')),
            captured_at TEXT,
            turn_hash BLOB CHECK(turn_hash IS NULL OR (part=0 AND length(turn_hash)=32)),
            content TEXT NOT NULL CHECK(length(CAST(content AS BLOB))<=65536),
            FOREIGN KEY(agent_id,session_key) REFERENCES session_transcripts(agent_id,session_key) ON DELETE RESTRICT
        )",
    )?;
    conn.execute_batch(&format!(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_session_transcript_turns_position ON session_transcript_turns(agent_id,session_key,position,part);
        CREATE INDEX IF NOT EXISTS idx_session_transcript_turns_keys ON session_transcript_turns(agent_id,session_key,position,revision,retired,turn_hash) WHERE part=0;
        CREATE INDEX IF NOT EXISTS idx_session_transcript_turns_revision ON session_transcript_turns(agent_id,session_key,revision,id,retired);
        CREATE INDEX IF NOT EXISTS idx_session_transcript_turns_retired ON session_transcript_turns(agent_id,session_key,retired) WHERE retired IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_session_transcripts_text ON session_transcripts(agent_id,session_key,updated_at,created_at,content_hash) WHERE turn_storage=0;
        DROP TRIGGER IF EXISTS session_transcript_turns_restrict_delete;
        DROP TRIGGER IF EXISTS session_transcript_turns_restrict_key;
        CREATE TRIGGER session_transcript_turns_restrict_delete BEFORE DELETE ON session_transcripts
        WHEN OLD.turn_storage=1 OR (OLD.turn_storage<>0 AND EXISTS(SELECT 1 FROM session_transcript_turns t WHERE t.agent_id=OLD.agent_id AND t.session_key=OLD.session_key))
        BEGIN SELECT RAISE(ABORT,'{ERROR}'); END;
        CREATE TRIGGER IF NOT EXISTS session_transcript_turns_discard_stage BEFORE DELETE ON session_transcripts WHEN OLD.turn_storage=0
        BEGIN DELETE FROM session_transcript_turns WHERE agent_id=OLD.agent_id AND session_key=OLD.session_key; END;
        CREATE TRIGGER session_transcript_turns_restrict_key BEFORE UPDATE ON session_transcripts
        WHEN (OLD.agent_id IS NOT NEW.agent_id OR OLD.session_key IS NOT NEW.session_key OR OLD.rowid IS NOT NEW.rowid)
            AND EXISTS(SELECT 1 FROM session_transcripts h
                WHERE (h.rowid IN (OLD.rowid,NEW.rowid) OR (h.agent_id=NEW.agent_id AND h.session_key=NEW.session_key))
                  AND (h.turn_storage IN (1,2) OR EXISTS(SELECT 1 FROM session_transcript_turns t WHERE t.agent_id=h.agent_id AND t.session_key=h.session_key)))
        BEGIN SELECT RAISE(ABORT,'{ERROR}'); END;
        CREATE TRIGGER IF NOT EXISTS session_transcript_turns_restrict_insert BEFORE INSERT ON session_transcripts
        WHEN (NEW.turn_storage IN (1,2) AND NEW.content IS NOT '')
            OR EXISTS(SELECT 1 FROM session_transcripts h
                WHERE (h.rowid=NEW.rowid AND (h.turn_storage IN (1,2) OR EXISTS(SELECT 1 FROM session_transcript_turns t WHERE t.agent_id=h.agent_id AND t.session_key=h.session_key)))
                   OR (h.agent_id=NEW.agent_id AND h.session_key=NEW.session_key AND h.turn_storage IN (1,2)
                       AND NOT EXISTS(SELECT 1 FROM session_transcript_turns t WHERE t.agent_id=h.agent_id AND t.session_key=h.session_key)))
        BEGIN SELECT RAISE(ABORT,'{ERROR}'); END;
        CREATE TRIGGER IF NOT EXISTS session_transcript_turns_restrict_replace AFTER INSERT ON session_transcripts
        WHEN EXISTS(SELECT 1 FROM session_transcript_turns t WHERE t.agent_id=NEW.agent_id AND t.session_key=NEW.session_key)
        BEGIN SELECT RAISE(ABORT,'{ERROR}'); END;
        CREATE TRIGGER IF NOT EXISTS session_transcript_turns_restrict_content BEFORE UPDATE OF content,content_hash,turn_storage ON session_transcripts
        WHEN (NEW.turn_storage IN (1,2) AND NEW.content IS NOT '')
            OR (OLD.turn_storage IN (1,2) AND (NEW.turn_storage NOT IN (1,2)
                OR (NEW.content_hash IS NOT OLD.content_hash AND NEW.turn_revision<=OLD.turn_revision)))
        BEGIN SELECT RAISE(ABORT,'{ERROR}'); END;"
    ))?;
    prepare_copies(conn)?;
    index_turns(conn)
}

fn prepare_copies(conn: &mut dyn Connection) -> Result<()> {
    let indexed = exists(conn, COPIES_FTS)? && !columns(conn, COPIES[0])?.contains("copy_kept");
    for table in COPIES {
        if !columns(conn, table)?.contains("copy_kept") {
            conn.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN copy_kept INTEGER NOT NULL DEFAULT 0"
            ))?;
        }
    }
    conn.execute_batch(&format!(
        "CREATE INDEX IF NOT EXISTS idx_memory_artifacts_transcript_session ON memory_artifacts(agent_id,COALESCE(NULLIF(session_key,''),session_id)) WHERE source_kind='transcript';
        CREATE INDEX IF NOT EXISTS idx_memory_artifacts_transcript_text ON memory_artifacts(copy_kept,agent_id,COALESCE(NULLIF(session_key,''),session_id),compartment_id,project,source_id,source_node_id,is_deleted) WHERE source_kind='transcript' AND content<>'';
        CREATE INDEX IF NOT EXISTS idx_session_summaries_transcript_text ON session_summaries(copy_kept,agent_id,session_key,compartment_id,project) WHERE source_type='transcript' AND content<>'';
        CREATE TRIGGER IF NOT EXISTS memory_artifacts_keep_transcript_hash BEFORE UPDATE OF source_sha256 ON memory_artifacts
        WHEN NEW.source_kind='transcript' AND NEW.source_sha256='{NO_TEXT_SHA256}' AND OLD.source_sha256<>NEW.source_sha256
        BEGIN SELECT RAISE(IGNORE); END;"
    ))?;
    for table in COPIES.into_iter().chain([HEAD]) {
        install_head_freshness_trigger(conn, table, "UPDATE")?;
    }
    if !indexed {
        return Ok(());
    }
    let shards = compartments_of(conn, COPIES_FTS)?;
    for compartment in std::iter::once(None).chain(shards.into_iter().map(Some)) {
        let index =
            compartment.map_or_else(|| COPIES_FTS.into(), |c| format!("{COPIES_FTS}__c{c}"));
        let label = compartment.map_or_else(|| "NULL".into(), |c| c.to_string());
        conn.execute_batch(&format!(
            "INSERT INTO {index}({index},rowid,content,source_path) SELECT 'delete',rowid,content,source_path FROM memory_artifacts WHERE source_kind='transcript' AND content='' AND compartment_id IS {label}"
        ))?;
        install_compartment_fts(conn, COPIES_FTS, compartment)?;
    }
    if exists(conn, "fts_shard_dirty")? {
        conn.execute_batch(&format!(
            "INSERT OR IGNORE INTO fts_shard_dirty(base,rowid) SELECT '{COPIES_FTS}',rowid FROM memory_artifacts WHERE source_kind='transcript' AND content=''"
        ))?;
    }
    Ok(())
}

fn compartments_of(conn: &mut dyn Connection, base: &str) -> Result<Vec<i64>> {
    let prefix = format!("{base}__c");
    let shards = query(
        conn,
        "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB ?",
        &[format!("{prefix}[0-9]*").into()],
    )?;
    Ok((0..shards.len())
        .filter_map(|i| {
            shards
                .value(i, "name")
                .and_then(Value::as_str)
                .and_then(|name| name.strip_prefix(&prefix))
                .and_then(|c| c.parse::<i64>().ok())
        })
        .collect())
}

fn index_turns(conn: &mut dyn Connection) -> Result<()> {
    conn.execute_batch(&format!(
        "CREATE VIRTUAL TABLE IF NOT EXISTS {TURNS_FTS} USING fts5(content, content='', contentless_delete=1)"
    ))?;
    let compartments = compartments_of(conn, "session_transcripts_fts")?;
    for compartment in std::iter::once(None).chain(compartments.into_iter().map(Some)) {
        install_compartment_fts(conn, "session_transcripts_fts", compartment)?;
    }
    if exists(conn, "fts_shard_repairs")? {
        run(
            conn,
            "INSERT OR IGNORE INTO fts_shard_repairs(base) VALUES(?)",
            &[TURNS_FTS.into()],
        )?;
    }
    initialize_fts_partition_repairs(conn)?;
    install_fts_admission_triggers(conn)
}
