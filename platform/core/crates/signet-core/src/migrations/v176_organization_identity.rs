use super::{add_column, has_column};
use crate::error::Result;
use crate::storage::Connection;

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(r###"
		CREATE TABLE IF NOT EXISTS organization (
			id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT, claimed_at TEXT, claimed_by TEXT,
			setup_token_hash TEXT, agent_model TEXT NOT NULL DEFAULT 'personal' CHECK (agent_model IN ('personal','single')),
			personal_agents_self_service INTEGER NOT NULL DEFAULT 1, password_login INTEGER NOT NULL DEFAULT 1,
			require_sso INTEGER NOT NULL DEFAULT 0, session_ttl_seconds INTEGER NOT NULL DEFAULT 604800,
			refresh_ttl_seconds INTEGER NOT NULL DEFAULT 2592000, access_ttl_seconds INTEGER NOT NULL DEFAULT 3600,
			connector_key_ttl_seconds INTEGER NOT NULL DEFAULT 2592000, legacy_key_deadline TEXT,
			oidc_json TEXT, audit_retention_days INTEGER NOT NULL DEFAULT 365, public_url TEXT, updated_at TEXT
		);
		INSERT OR IGNORE INTO organization (id) VALUES (1);
		CREATE TABLE IF NOT EXISTS users (
			id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE, display_name TEXT NOT NULL,
			role TEXT NOT NULL CHECK (role IN ('admin','operator','member','readonly')), compliance INTEGER NOT NULL DEFAULT 0,
			status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deactivated')),
			password_hash TEXT, oidc_issuer TEXT, oidc_subject TEXT, personal_agent_id TEXT, default_read_agent_id TEXT,
			created_at TEXT, updated_at TEXT, deactivated_at TEXT, last_active_at TEXT, UNIQUE (oidc_issuer, oidc_subject)
		);
		CREATE TABLE IF NOT EXISTS groups (
			id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, description TEXT,
			managed_by TEXT NOT NULL DEFAULT 'signet' CHECK (managed_by IN ('signet','idp')), idp_group TEXT, created_at TEXT, updated_at TEXT
		);
		CREATE TABLE IF NOT EXISTS group_members (
			group_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner','member')),
			managed_by TEXT NOT NULL DEFAULT 'signet', created_at TEXT, PRIMARY KEY (group_id,user_id)
		);
		CREATE TABLE IF NOT EXISTS devices (
			id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, platform TEXT, created_at TEXT, last_seen_at TEXT, revoked_at TEXT
		);
		CREATE TABLE IF NOT EXISTS auth_sessions (
			id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('browser','cli','desktop')),
			device_id TEXT, token_hash TEXT NOT NULL, access_expires_at TEXT NOT NULL, refresh_hash TEXT, refresh_expires_at TEXT,
			csrf_hash TEXT, created_at TEXT, last_used_at TEXT, revoked_at TEXT, revoked_reason TEXT, user_agent TEXT, ip TEXT
		);
		CREATE TABLE IF NOT EXISTS device_authorizations (
			id TEXT PRIMARY KEY, device_code_hash TEXT UNIQUE, user_code TEXT UNIQUE,
			client TEXT CHECK (client IN ('cli','desktop')), device_name TEXT, platform TEXT,
			status TEXT CHECK (status IN ('pending','approved','denied','consumed','expired')), user_id TEXT, session_id TEXT,
			created_at TEXT, expires_at TEXT, approved_at TEXT, last_polled_at TEXT
		);
		CREATE TABLE IF NOT EXISTS user_invites (
			id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, email TEXT, role TEXT NOT NULL,
			group_ids_json TEXT NOT NULL DEFAULT '[]', created_by TEXT, created_at TEXT, expires_at TEXT, used_at TEXT, used_by TEXT
		);
		CREATE TABLE IF NOT EXISTS audit_events (
			id TEXT PRIMARY KEY, at TEXT NOT NULL, actor_user_id TEXT, actor_credential TEXT, action TEXT NOT NULL,
			target_kind TEXT, target_id TEXT, agent_id TEXT, outcome TEXT NOT NULL CHECK (outcome IN ('ok','denied','failed')), detail_json TEXT
		);
		CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_events (at);
		CREATE INDEX IF NOT EXISTS idx_audit_actor ON audit_events (actor_user_id, at);
		CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_events (action, at);
		CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_events (target_kind,target_id);
		CREATE TABLE IF NOT EXISTS org_jobs (
			id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','running','complete','incomplete','failed','cancelled')),
			params_json TEXT, progress_json TEXT, error TEXT, created_by TEXT, created_at TEXT, started_at TEXT, finished_at TEXT
		);
	"###)?;
    add_column(
        conn,
        "agents",
        "kind",
        r###"TEXT NOT NULL DEFAULT 'legacy' CHECK (kind IN ('legacy','personal','team','organization'))"###,
    )?;
    add_column(conn, "agents", "owner_user_id", r###"TEXT"###)?;
    add_column(conn, "agents", "owner_group_id", r###"TEXT"###)?;
    add_column(conn, "agents", "archived_at", r###"TEXT"###)?;
    add_column(conn, "api_keys", "user_id", r###"TEXT"###)?;
    add_column(conn, "api_keys", "device_id", r###"TEXT"###)?;
    add_column(conn, "api_keys", "session_id", r###"TEXT"###)?;
    add_column(
        conn,
        "api_keys",
        "kind",
        r###"TEXT NOT NULL DEFAULT 'legacy' CHECK (kind IN ('legacy','connector','personal','shared'))"###,
    )?;
    if !has_column(conn, "api_keys", "legacy")? {
        add_column(
            conn,
            "api_keys",
            "legacy",
            r###"INTEGER NOT NULL DEFAULT 0"###,
        )?;
        conn.execute_batch(r###"UPDATE api_keys SET legacy = 1"###)?;
    }
    add_column(
        conn,
        "auth_sessions",
        "refresh_retry_json",
        r###"TEXT NOT NULL DEFAULT '[]'"###,
    )?;
    add_column(conn, "memories", "author_user_id", r###"TEXT"###)?;
    add_column(
        conn,
        "session_transcripts",
        "speaker_user_id",
        r###"TEXT"###,
    )?;
    add_column(conn, "memory_artifacts", "author_user_id", r###"TEXT"###)?;
    add_column(conn, "documents", "author_user_id", r###"TEXT"###)?;
    add_column(conn, "source_import_jobs", "author_user_id", r###"TEXT"###)?;
    add_column(
        conn,
        "source_import_jobs",
        "author_credential",
        r###"TEXT NOT NULL DEFAULT 'system'"###,
    )?;
    add_column(conn, "board_posts", "author_user_id", r###"TEXT"###)?;
    add_column(
        conn,
        "board_posts",
        "author_credential",
        r###"TEXT NOT NULL DEFAULT 'system'"###,
    )?;
    add_column(conn, "session_summaries", "author_user_id", r###"TEXT"###)?;
    add_column(conn, "ontology_proposals", "author_user_id", r###"TEXT"###)?;
    add_column(conn, "entities", "person_user_id", r###"TEXT"###)?;
    conn.execute_batch(
        r###"CREATE INDEX IF NOT EXISTS idx_memories_author_user_id ON memories(author_user_id)"###,
    )?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_documents_author_user_id ON documents(author_user_id)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_memory_artifacts_author_user_id ON memory_artifacts(author_user_id)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_session_summaries_author_user_id ON session_summaries(author_user_id)"###)?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_session_transcripts_speaker_user_id ON session_transcripts(speaker_user_id)"###)?;
    conn.execute_batch(
        r###"CREATE INDEX IF NOT EXISTS idx_agents_kind_user ON agents(kind,owner_user_id)"###,
    )?;
    conn.execute_batch(
        r###"CREATE INDEX IF NOT EXISTS idx_agents_kind_group ON agents(kind,owner_group_id)"###,
    )?;
    conn.execute_batch(r###"CREATE INDEX IF NOT EXISTS idx_device_authorizations_status_expiry ON device_authorizations(status,expires_at)"###)?;
    conn.execute_batch(r###"CREATE UNIQUE INDEX IF NOT EXISTS idx_entities_person_user ON entities (agent_id, person_user_id) WHERE person_user_id IS NOT NULL"###)?;
    Ok(())
}
