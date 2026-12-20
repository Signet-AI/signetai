use crate::compartments::{columns, exists, query, run};
use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[
        "vector_shard_keys",
        "vector_shard_recall_rows",
        "vector_shard_repair_partitions",
        "vector_shard_singletons",
        "vector_shard_members",
        "vector_shard_dirty",
        "vector_shard_unresolved",
        "vector_shard_repairs",
    ],
    indexes: &[
        "idx_vector_shard_keys_admission",
        "idx_vector_shard_members_partition",
        "idx_vector_shard_members_embedding",
        "idx_vector_shard_recall_scope",
    ],
    triggers: &[],
    columns: &[
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "projection",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "generation",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "fingerprint",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "agent_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "visibility",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "project",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "embedding_compartment_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "in_flight_jobs",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "row_count",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "recall_indexed_count",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "recall_eligible_count",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "recall_kind",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_keys",
            column: "retired_generation",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_recall_rows",
            column: "partition_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_recall_rows",
            column: "embedding_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_recall_rows",
            column: "memory_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_recall_rows",
            column: "memory_scope",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_recall_rows",
            column: "is_current",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_recall_rows",
            column: "is_aggregate",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repair_partitions",
            column: "projection",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repair_partitions",
            column: "generation",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repair_partitions",
            column: "partition_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_singletons",
            column: "partition_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_singletons",
            column: "vector",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_members",
            column: "projection",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_members",
            column: "generation",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_members",
            column: "embedding_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_members",
            column: "partition_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_dirty",
            column: "projection",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_dirty",
            column: "generation",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_dirty",
            column: "embedding_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_unresolved",
            column: "projection",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_unresolved",
            column: "generation",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_unresolved",
            column: "embedding_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repairs",
            column: "projection",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repairs",
            column: "store",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repairs",
            column: "phase",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repairs",
            column: "active_slot",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repairs",
            column: "active_generation",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repairs",
            column: "last_generation",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repairs",
            column: "building_generation",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repairs",
            column: "cursor",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repairs",
            column: "job_id",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repairs",
            column: "source_root",
            optional: false,
        },
        super::ColumnArtifact {
            table: "vector_shard_repairs",
            column: "projection_root",
            optional: false,
        },
    ],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    let recall_missing = !exists(conn, "vector_shard_recall_rows")?;
    conn.execute_batch(
        r###"CREATE TABLE IF NOT EXISTS vector_shard_keys (
		id INTEGER PRIMARY KEY,
		projection TEXT NOT NULL,
		generation INTEGER NOT NULL,
		fingerprint TEXT NOT NULL,
		agent_id TEXT NOT NULL CHECK(length(agent_id)>0),
		visibility TEXT NOT NULL,
		project TEXT,
		compartment_id INTEGER,
		embedding_compartment_id INTEGER,
		in_flight_jobs TEXT NOT NULL CHECK(json_valid(in_flight_jobs)),
		row_count INTEGER NOT NULL DEFAULT 0 CHECK(row_count>=0),
		retired_generation INTEGER,
		UNIQUE(projection,generation,fingerprint))"###,
    )?;
    conn.execute_batch(
        r###"CREATE TABLE IF NOT EXISTS vector_shard_members (
		projection TEXT NOT NULL,
		generation INTEGER NOT NULL,
		embedding_id TEXT NOT NULL,
		partition_id INTEGER NOT NULL REFERENCES vector_shard_keys(id),
		PRIMARY KEY(projection,generation,embedding_id)) WITHOUT ROWID"###,
    )?;
    if !columns(conn, "vector_shard_keys")?.contains("retired_generation") {
        conn.execute_batch(
            r###"ALTER TABLE vector_shard_keys ADD COLUMN retired_generation INTEGER"###,
        )?;
    }
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS vector_shard_repair_partitions(projection TEXT NOT NULL,generation INTEGER NOT NULL,partition_id INTEGER NOT NULL,PRIMARY KEY(projection,generation,partition_id)) WITHOUT ROWID"###)?;
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS vector_shard_singletons(partition_id INTEGER PRIMARY KEY REFERENCES vector_shard_keys(id) ON DELETE CASCADE,vector BLOB NOT NULL)"###)?;
    for table in ["vector_shard_dirty", "vector_shard_unresolved"] {
        conn.execute_batch(&format!(r###"CREATE TABLE IF NOT EXISTS {table}(projection TEXT NOT NULL,generation INTEGER NOT NULL,embedding_id TEXT NOT NULL,PRIMARY KEY(projection,generation,embedding_id)) WITHOUT ROWID"###))?;
    }
    conn.execute_batch(
        r###"CREATE TABLE IF NOT EXISTS vector_shard_repairs (
		projection TEXT PRIMARY KEY,
		store TEXT NOT NULL,
		phase TEXT NOT NULL CHECK(phase IN ('pending','copying','verify','prepared','ready')),
		active_slot INTEGER NOT NULL DEFAULT 0 CHECK(active_slot IN (0,1)),
		active_generation INTEGER NOT NULL DEFAULT 1,
		last_generation INTEGER NOT NULL DEFAULT 1,
		building_generation INTEGER,
		cursor TEXT NOT NULL DEFAULT '',
		job_id TEXT,
		source_root INTEGER,
		projection_root INTEGER)"###,
    )?;
    if !columns(conn, "vector_shard_repairs")?.contains("last_generation") {
        conn.execute_batch(r###"ALTER TABLE vector_shard_repairs ADD COLUMN last_generation INTEGER NOT NULL DEFAULT 1"###)?;
    }
    conn.execute_batch(r###"UPDATE vector_shard_repairs SET last_generation=MAX(last_generation,active_generation,COALESCE(building_generation,0)) WHERE projection IN ('vec_embeddings','vec_embeddings_staging')"###)?;
    if !columns(conn, "vector_shard_keys")?.contains("recall_kind") {
        conn.execute_batch(r###"ALTER TABLE vector_shard_keys ADD COLUMN recall_kind INTEGER"###)?;
    }
    for column in ["recall_indexed_count", "recall_eligible_count"] {
        if !columns(conn, "vector_shard_keys")?.contains(column) {
            conn.execute_batch(&format!(r###"ALTER TABLE vector_shard_keys ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0 CHECK({column}>=0)"###))?;
        }
    }
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS vector_shard_recall_rows(partition_id INTEGER NOT NULL REFERENCES vector_shard_keys(id) ON DELETE CASCADE,embedding_id TEXT NOT NULL,memory_id TEXT,memory_scope TEXT,is_current INTEGER NOT NULL,is_aggregate INTEGER NOT NULL,PRIMARY KEY(partition_id,embedding_id)) WITHOUT ROWID"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_vector_shard_members_embedding ON vector_shard_members(projection,embedding_id,partition_id)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_vector_shard_recall_scope ON vector_shard_recall_rows(partition_id,is_current,memory_scope,is_aggregate,memory_id)"###)?;
    for (event, operation, row, delta) in
        [("ai", "INSERT", "new", "+1"), ("ad", "DELETE", "old", "-1")]
    {
        conn.execute_batch(&format!(r###"CREATE TRIGGER IF NOT EXISTS vector_shard_recall_{event} AFTER {operation} ON vector_shard_recall_rows BEGIN UPDATE vector_shard_keys SET recall_indexed_count=recall_indexed_count{delta},recall_eligible_count=recall_eligible_count+CASE WHEN {row}.is_current=1 AND {row}.memory_scope IS NULL AND {row}.is_aggregate=0 THEN {delta} ELSE 0 END WHERE id={row}.partition_id; END"###))?;
    }
    if recall_missing {
        conn.execute_batch(r###"UPDATE vector_shard_repairs SET phase='pending' WHERE EXISTS(SELECT 1 FROM vector_shard_members m WHERE m.projection=vector_shard_repairs.projection)"###)?;
    }
    conn.execute_batch(r###"UPDATE vector_shard_repairs SET phase='pending' WHERE EXISTS(SELECT 1 FROM vector_shard_keys k WHERE k.projection=vector_shard_repairs.projection AND k.retired_generation IS NULL AND k.row_count>0 AND (k.recall_indexed_count!=k.row_count OR k.recall_kind IS NULL OR CASE WHEN json_valid(k.fingerprint) THEN json_array_length(k.fingerprint)!=7 ELSE 1 END))"###)?;
    conn.execute_batch(r###"DROP INDEX IF EXISTS idx_vector_shard_keys_admission"###)?;
    conn.execute_batch(r###"CREATE INDEX idx_vector_shard_keys_admission ON vector_shard_keys(projection,compartment_id,embedding_compartment_id,retired_generation,generation,agent_id,visibility,project,in_flight_jobs,row_count)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_vector_shard_members_partition ON vector_shard_members(partition_id,embedding_id)"###)?;
    conn.execute_batch(r###"DROP TRIGGER IF EXISTS vector_shard_members_ai;DROP TRIGGER IF EXISTS vector_shard_members_ad"###)?;
    conn.execute_batch(r###"CREATE TRIGGER IF NOT EXISTS vector_shard_members_ai AFTER INSERT ON vector_shard_members BEGIN UPDATE vector_shard_keys SET row_count=row_count+1 WHERE id=new.partition_id; DELETE FROM vector_shard_singletons WHERE partition_id=new.partition_id; END"###)?;
    conn.execute_batch(r###"CREATE TRIGGER IF NOT EXISTS vector_shard_members_ad AFTER DELETE ON vector_shard_members BEGIN UPDATE vector_shard_keys SET row_count=row_count-1 WHERE id=old.partition_id; DELETE FROM vector_shard_singletons WHERE partition_id=old.partition_id; DELETE FROM vector_shard_recall_rows WHERE partition_id=old.partition_id AND embedding_id=old.embedding_id; END"###)?;
    for (projection, store) in [
        ("vec_embeddings", "embeddings"),
        ("vec_embeddings_staging", "embeddings_staging"),
    ] {
        let root = query(
            conn,
            "SELECT rootpage FROM sqlite_master WHERE name=? AND type='table'",
            &[store.into()],
        )?;
        let populated = !root.is_empty()
            && !query(conn, &format!("SELECT 1 found FROM {store} LIMIT 1"), &[])?.is_empty();
        run(
            conn,
            "INSERT OR IGNORE INTO vector_shard_repairs(projection,store,phase,source_root) VALUES(?,?,?,?)",
            &[
                projection.into(),
                store.into(),
                (if populated { "pending" } else { "ready" }).into(),
                root.first("rootpage")
                    .cloned()
                    .unwrap_or(crate::Value::Null),
            ],
        )?;
    }
    Ok(())
}
