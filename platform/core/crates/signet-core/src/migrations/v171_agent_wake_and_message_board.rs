use super::{add_column, columns, has_column};
use crate::error::Result;
use crate::storage::Connection;
use crate::storage::{Params, Value};

fn sequence(value: &Value) -> Option<f64> {
    let number = match value {
        Value::Integer(value) => *value as f64,
        Value::Real(value) => *value,
        _ => return None,
    };
    (number.is_finite() && number.fract() == 0.0 && number > 0.0).then_some(number)
}

pub(super) fn up(conn: &mut dyn Connection, _ctx: &crate::migrations::Context) -> Result<()> {
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS cross_agent_message_wakes (
			message_id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			harness TEXT NOT NULL,
			woken_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_cross_agent_message_wakes_session
			ON cross_agent_message_wakes(session_key, woken_at);

		CREATE TABLE IF NOT EXISTS board_topics (
			slug TEXT PRIMARY KEY,
			title TEXT,
			description TEXT,
			created_by_agent_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);

		CREATE TABLE IF NOT EXISTS board_threads (
			id TEXT PRIMARY KEY,
			topic_slug TEXT NOT NULL,
			title TEXT NOT NULL,
			author_agent_id TEXT NOT NULL,
			author_session_key TEXT,
			author_harness TEXT,
			status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'archived')),
			pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
			source_message_id TEXT,
			post_count INTEGER NOT NULL DEFAULT 0 CHECK (post_count >= 0),
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			last_post_at TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS idx_board_threads_topic_activity
			ON board_threads(topic_slug, last_post_at DESC, id);
		CREATE INDEX IF NOT EXISTS idx_board_threads_activity
			ON board_threads(last_post_at DESC, id);
		DROP INDEX IF EXISTS idx_board_threads_author;
		CREATE INDEX idx_board_threads_author
			ON board_threads(author_agent_id, author_session_key);

		CREATE TABLE IF NOT EXISTS board_thread_tags (
			thread_id TEXT NOT NULL,
			tag TEXT NOT NULL,
			PRIMARY KEY (thread_id, tag)
		);
		CREATE INDEX IF NOT EXISTS idx_board_thread_tags_tag
			ON board_thread_tags(tag, thread_id);

		CREATE TABLE IF NOT EXISTS board_posts (
			id TEXT PRIMARY KEY,
			seq INTEGER NOT NULL,
			thread_id TEXT NOT NULL,
			author_agent_id TEXT NOT NULL,
			author_session_key TEXT,
			author_harness TEXT,
			body TEXT NOT NULL,
			reply_to_post_id TEXT,
			created_at TEXT NOT NULL,
			projected_at TEXT
		);
	"###,
    )?;
    add_column(conn, "board_posts", "seq", "INTEGER")?;
    let rows = conn.query(
        "SELECT rowid AS rid, seq FROM board_posts ORDER BY rowid ASC",
        Params::None,
    )?;
    let mut max = 0.0_f64;
    let mut used = std::collections::HashSet::new();
    for i in 0..rows.len() {
        if let Some(seq) = rows.value(i, "seq").and_then(sequence) {
            max = max.max(seq);
        }
    }
    for i in 0..rows.len() {
        let seq = rows.value(i, "seq").and_then(sequence);
        if seq.is_some_and(|s| used.insert(s.to_bits())) {
            continue;
        }
        max += 1.0;
        if let Some(rid) = rows.value(i, "rid") {
            conn.execute(
                "UPDATE board_posts SET seq = ? WHERE rowid = ?",
                Params::Positional(&[Value::Real(max), rid.clone()]),
            )?;
        }
    }
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS board_reads (
			agent_id TEXT NOT NULL,
			thread_id TEXT NOT NULL,
			last_read_at TEXT NOT NULL,
			last_read_post_seq INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (agent_id, thread_id)
		);
		CREATE INDEX IF NOT EXISTS idx_board_reads_thread
			ON board_reads(thread_id);

	"###,
    )?;
    if !has_column(conn, "board_reads", "last_read_post_seq")? {
        conn.execute_batch(r###"ALTER TABLE board_reads ADD COLUMN last_read_post_seq INTEGER NOT NULL DEFAULT 0"###)?;
        conn.execute_batch(
            r###"
		UPDATE board_reads SET last_read_post_seq = COALESCE((
			SELECT MAX(p.seq) FROM board_posts p
			WHERE p.thread_id = board_reads.thread_id AND p.created_at <= board_reads.last_read_at
		), 0)
	"###,
        )?;
    }
    let present = columns(conn, "board_notices")?;
    if !present.is_empty()
        && (!present.contains("notified_post_seq") || present.contains("notified_at"))
    {
        conn.execute_batch("SAVEPOINT repair_board_notices")?;
        let result = (|| -> Result<()> {
            conn.execute_batch(r###"DROP TABLE IF EXISTS board_notices_repair"###)?;
            conn.execute_batch(
                r###"
			CREATE TABLE board_notices_repair (
				agent_id TEXT NOT NULL,
				session_key TEXT NOT NULL,
				thread_id TEXT NOT NULL,
				notified_post_seq INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (agent_id, session_key, thread_id)
			)
		"###,
            )?;

            let seq_expr = if present.contains("notified_post_seq") {
                "COALESCE(n.notified_post_seq, 0)"
            } else {
                "0"
            };
            let at_expr = if present.contains("notified_at") {
                "COALESCE((SELECT MAX(p.seq) FROM board_posts p WHERE p.thread_id = n.thread_id AND p.created_at <= n.notified_at), 0)"
            } else {
                "0"
            };
            conn.execute_batch(&format!(
                r###"
			INSERT INTO board_notices_repair (agent_id, session_key, thread_id, notified_post_seq)
			SELECT n.agent_id, n.session_key, n.thread_id, MAX({seq_expr}, {at_expr})
			FROM board_notices n
		"###
            ))?;
            conn.execute_batch(r###"DROP TABLE board_notices"###)?;
            conn.execute_batch(r###"ALTER TABLE board_notices_repair RENAME TO board_notices"###)?;
            Ok(())
        })();
        if let Err(error) = result {
            conn.execute_batch("ROLLBACK TO repair_board_notices")?;
            conn.execute_batch("RELEASE repair_board_notices")?;
            return Err(error);
        }
        conn.execute_batch("RELEASE repair_board_notices")?;
    }
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS board_notices (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			thread_id TEXT NOT NULL,
			notified_post_seq INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (agent_id, session_key, thread_id)
		);
		DROP INDEX IF EXISTS idx_board_posts_thread;
		CREATE UNIQUE INDEX IF NOT EXISTS idx_board_posts_seq
			ON board_posts(seq);
		CREATE INDEX IF NOT EXISTS idx_board_posts_thread
			ON board_posts(thread_id, seq);
		CREATE INDEX IF NOT EXISTS idx_board_posts_author
			ON board_posts(author_agent_id, author_session_key, thread_id);
		CREATE INDEX IF NOT EXISTS idx_board_posts_unprojected
			ON board_posts(created_at, id) WHERE projected_at IS NULL;

		CREATE INDEX IF NOT EXISTS idx_board_reads_thread
			ON board_reads(thread_id);
		CREATE INDEX IF NOT EXISTS idx_board_notices_thread
			ON board_notices(thread_id);
	"###,
    )?;
    Ok(())
}
