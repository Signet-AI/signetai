use crate::compartments::{FTS_BASES, TURNS_FTS, run};
use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &[
        "fts_shard_keys",
        "fts_shard_members",
        "fts_shard_dirty",
        "fts_shard_repair_partitions",
        "fts_shard_repairs",
    ],
    indexes: &[
        "idx_fts_shard_keys_admission",
        "idx_fts_shard_keys_agent",
        "idx_fts_shard_keys_fingerprint",
        "idx_fts_shard_keys_retired",
        "idx_fts_shard_members_partition",
        "idx_fts_shard_members_row",
    ],
    verify: None,
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS fts_shard_keys(id INTEGER PRIMARY KEY,base TEXT NOT NULL,generation INTEGER NOT NULL,fingerprint TEXT NOT NULL,agent_id TEXT NOT NULL,visibility TEXT NOT NULL,project TEXT,compartment_id INTEGER,embedding_compartment_id INTEGER,in_flight_jobs TEXT NOT NULL DEFAULT '[]',row_count INTEGER NOT NULL DEFAULT 0,retired_generation INTEGER,UNIQUE(base,generation,fingerprint))"###)?;
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS fts_shard_members(base TEXT NOT NULL,generation INTEGER NOT NULL,rowid INTEGER NOT NULL,partition_id INTEGER NOT NULL REFERENCES fts_shard_keys(id),PRIMARY KEY(base,generation,rowid))"###)?;
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS fts_shard_dirty(base TEXT NOT NULL,rowid INTEGER NOT NULL,PRIMARY KEY(base,rowid))"###)?;
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS fts_shard_repair_partitions(base TEXT NOT NULL,generation INTEGER NOT NULL,partition_id INTEGER NOT NULL,PRIMARY KEY(base,generation,partition_id))"###)?;
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS fts_shard_repairs(base TEXT PRIMARY KEY,phase TEXT NOT NULL DEFAULT 'pending',active_generation INTEGER NOT NULL DEFAULT 0,last_generation INTEGER NOT NULL DEFAULT 0,building_generation INTEGER,cursor INTEGER NOT NULL DEFAULT 0,partition_cursor INTEGER NOT NULL DEFAULT 0,job_id TEXT,source_root INTEGER)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_fts_shard_keys_admission ON fts_shard_keys(base,agent_id,compartment_id,embedding_compartment_id,retired_generation,generation,visibility,project,in_flight_jobs,row_count)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_fts_shard_members_partition ON fts_shard_members(partition_id,rowid)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_fts_shard_members_row ON fts_shard_members(base,rowid,generation)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_fts_shard_keys_agent ON fts_shard_keys(base,agent_id,id)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_fts_shard_keys_fingerprint ON fts_shard_keys(base,fingerprint,generation)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_fts_shard_keys_retired ON fts_shard_keys(base,retired_generation,id)"###)?;
    for base in FTS_BASES.into_iter().filter(|base| *base != TURNS_FTS) {
        run(
            conn,
            "INSERT OR IGNORE INTO fts_shard_repairs(base) VALUES(?)",
            &[base.into()],
        )?;
    }
    Ok(())
}
