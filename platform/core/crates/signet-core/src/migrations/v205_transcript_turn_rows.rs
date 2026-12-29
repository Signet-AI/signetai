use crate::compartments::columns;
use crate::{Connection, Result};

const HEAD: &str = "session_transcripts";
const TURNS: &str = "session_transcript_turns";

pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[TURNS],
    indexes: &[
        "idx_session_transcript_turns_position",
        "idx_session_transcript_turns_keys",
        "idx_session_transcript_turns_revision",
        "idx_session_transcript_turns_retired",
        "idx_session_transcript_turns_relabel",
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
    ],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &super::Context) -> Result<()> {
    let fields = columns(conn, HEAD)?;
    for field in ARTIFACTS.columns {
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
            id INTEGER PRIMARY KEY,
            agent_id TEXT NOT NULL,
            session_key TEXT NOT NULL,
            project TEXT,
            compartment_id INTEGER REFERENCES compartments(id),
            source_id TEXT,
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
    let fields = columns(conn, TURNS)?;
    for (name, decl) in [
        ("project", "TEXT"),
        ("compartment_id", "INTEGER REFERENCES compartments(id)"),
        ("source_id", "TEXT"),
        ("part", "INTEGER NOT NULL DEFAULT 0"),
        ("role", "TEXT CHECK(role IN ('user','assistant','unknown'))"),
        ("captured_at", "TEXT"),
        (
            "turn_hash",
            "BLOB CHECK(turn_hash IS NULL OR (part=0 AND length(turn_hash)=32))",
        ),
        ("revision", "INTEGER NOT NULL DEFAULT 0"),
        ("retired", "INTEGER CHECK(retired>revision)"),
    ] {
        if !fields.contains(name) {
            conn.execute_batch(&format!("ALTER TABLE {TURNS} ADD COLUMN {name} {decl}"))?;
        }
    }
    conn.execute_batch(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_session_transcript_turns_position ON session_transcript_turns(agent_id,session_key,position,part);
        CREATE INDEX IF NOT EXISTS idx_session_transcript_turns_keys ON session_transcript_turns(agent_id,session_key,position,revision,retired,turn_hash,compartment_id) WHERE part=0;
        CREATE INDEX IF NOT EXISTS idx_session_transcript_turns_revision ON session_transcript_turns(agent_id,session_key,revision);
        CREATE INDEX IF NOT EXISTS idx_session_transcript_turns_retired ON session_transcript_turns(agent_id,session_key,retired) WHERE retired IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_session_transcript_turns_relabel ON session_transcript_turns(agent_id,id)",
    )?;
    super::install_write_guards(conn)?;
    for (suffix, event) in [
        ("bi", "INSERT"),
        (
            "bu",
            "UPDATE OF agent_id,session_key,project,compartment_id,source_id",
        ),
    ] {
        conn.execute_batch(&format!(
            "CREATE TRIGGER IF NOT EXISTS session_transcript_turns_parent_{suffix} BEFORE {event} ON {TURNS}
            WHEN NOT EXISTS(SELECT 1 FROM {HEAD} h WHERE h.agent_id=NEW.agent_id AND h.session_key=NEW.session_key
                AND h.project IS NEW.project AND h.compartment_id IS NEW.compartment_id AND h.source_id IS NEW.source_id)
            BEGIN SELECT RAISE(ABORT,'transcript_turn_scope_mismatch'); END"
        ))?;
    }
    conn.execute_batch(
        "CREATE TRIGGER IF NOT EXISTS session_transcript_turns_restrict_delete BEFORE DELETE ON session_transcripts
        WHEN EXISTS(SELECT 1 FROM session_transcript_turns t WHERE t.agent_id=OLD.agent_id AND t.session_key=OLD.session_key)
        BEGIN SELECT RAISE(ABORT,'transcript_turns_not_empty'); END;
        CREATE TRIGGER IF NOT EXISTS session_transcript_turns_restrict_key BEFORE UPDATE OF agent_id,session_key ON session_transcripts
        WHEN (OLD.agent_id IS NOT NEW.agent_id OR OLD.session_key IS NOT NEW.session_key)
            AND EXISTS(SELECT 1 FROM session_transcript_turns t WHERE t.agent_id=OLD.agent_id AND t.session_key=OLD.session_key)
        BEGIN SELECT RAISE(ABORT,'transcript_turns_not_empty'); END",
    )?;
    Ok(())
}
