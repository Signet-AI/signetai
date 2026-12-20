use crate::compartments::{exists, initialize_fts_partition_repairs};
use crate::{Connection, Result};
pub(super) const ARTIFACTS: super::Artifacts = super::Artifacts {
    tables: &["fts_shard_pending", "fts_shard_pending_rows"],
    indexes: &["idx_fts_shard_pending_admission"],
    triggers: &[],
    columns: &[],
};

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(r###"CREATE TABLE IF NOT EXISTS fts_shard_pending(base TEXT NOT NULL,fingerprint TEXT NOT NULL,agent_id TEXT NOT NULL,visibility TEXT NOT NULL,project TEXT,compartment_id INTEGER,embedding_compartment_id INTEGER,in_flight_jobs TEXT NOT NULL,dirty_count INTEGER NOT NULL,PRIMARY KEY(base,fingerprint));CREATE TABLE IF NOT EXISTS fts_shard_pending_rows(base TEXT NOT NULL,rowid INTEGER NOT NULL,fingerprint TEXT NOT NULL,agent_id TEXT NOT NULL,visibility TEXT NOT NULL,project TEXT,compartment_id INTEGER,embedding_compartment_id INTEGER,in_flight_jobs TEXT NOT NULL,PRIMARY KEY(base,rowid,fingerprint));CREATE INDEX IF NOT EXISTS idx_fts_shard_pending_admission ON fts_shard_pending(base,agent_id,compartment_id,embedding_compartment_id,visibility,project,in_flight_jobs)"###)?;
    conn.execute_batch(r###"CREATE TRIGGER IF NOT EXISTS fts_pending_insert AFTER INSERT ON fts_shard_pending_rows BEGIN INSERT INTO fts_shard_pending VALUES(new.base,new.fingerprint,new.agent_id,new.visibility,new.project,new.compartment_id,new.embedding_compartment_id,new.in_flight_jobs,1) ON CONFLICT(base,fingerprint) DO UPDATE SET dirty_count=dirty_count+1; END;CREATE TRIGGER IF NOT EXISTS fts_pending_delete AFTER DELETE ON fts_shard_pending_rows BEGIN UPDATE fts_shard_pending SET dirty_count=dirty_count-1 WHERE base=old.base AND fingerprint=old.fingerprint;DELETE FROM fts_shard_pending WHERE base=old.base AND fingerprint=old.fingerprint AND dirty_count=0;END"###)?;
    if exists(conn, "fts_shard_dirty")? {
        conn.execute_batch(r###"CREATE TRIGGER IF NOT EXISTS fts_dirty_delete AFTER DELETE ON fts_shard_dirty BEGIN DELETE FROM fts_shard_pending_rows WHERE base=old.base AND rowid=old.rowid;END"###)?;
    }
    initialize_fts_partition_repairs(conn)?;
    Ok(())
}
