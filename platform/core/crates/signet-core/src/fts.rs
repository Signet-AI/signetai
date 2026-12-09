use crate::error::Result;
use crate::storage::{Connection, Params};

pub fn create_memories_fts(conn: &mut dyn Connection) -> Result<()> {
    let partitioned = !conn
        .query(
            "SELECT 1 FROM pragma_table_info('memories') WHERE name='compartment_id'",
            Params::None,
        )?
        .is_empty();
    conn.execute_batch(
        r###"
		CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
			content,
			content='memories',
			content_rowid='rowid',
			tokenize='porter unicode61'
		);
	"###,
    )?;
    conn.execute_batch(
        r###"
		CREATE TABLE IF NOT EXISTS memories_fts_state (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			memory_count INTEGER NOT NULL,
			indexed_count INTEGER NOT NULL,
			updated_at TEXT NOT NULL
		);
		INSERT OR IGNORE INTO memories_fts_state (id, memory_count, indexed_count, updated_at)
		VALUES (
			1,
			-1,
			0,
			datetime('now')
		);
	"###,
    )?;
    if partitioned {
        conn.execute_batch(r###"
   DROP TRIGGER IF EXISTS memories_ai;
   DROP TRIGGER IF EXISTS memories_ad;
   DROP TRIGGER IF EXISTS memories_au;
   DROP TRIGGER IF EXISTS memories_fts_ai;
   DROP TRIGGER IF EXISTS memories_fts_ad;
   DROP TRIGGER IF EXISTS memories_fts_au;
   CREATE TRIGGER memories_ai AFTER INSERT ON memories WHEN new.compartment_id IS NULL BEGIN
    INSERT INTO memories_fts(rowid,content) VALUES(new.rowid,new.content);
    UPDATE memories_fts_state SET memory_count=CASE WHEN memory_count<0 THEN -1 ELSE memory_count+1 END,indexed_count=indexed_count+1 WHERE id=1;
   END;
   CREATE TRIGGER memories_ad AFTER DELETE ON memories WHEN old.compartment_id IS NULL BEGIN
    UPDATE memories_fts_state SET memory_count=CASE WHEN memory_count<0 THEN -1 ELSE MAX(0,memory_count-1) END,indexed_count=MAX(0,indexed_count-CASE WHEN EXISTS(SELECT 1 FROM memories_fts_docsize WHERE id=old.rowid) THEN 1 ELSE 0 END) WHERE id=1;
    INSERT INTO memories_fts(memories_fts,rowid,content) VALUES('delete',old.rowid,old.content);
   END;
   CREATE TRIGGER memories_au AFTER UPDATE OF content,compartment_id ON memories BEGIN
    UPDATE memories_fts_state SET memory_count=CASE WHEN memory_count<0 THEN -1 ELSE memory_count+(new.compartment_id IS NULL)-(old.compartment_id IS NULL) END,indexed_count=MAX(0,indexed_count-CASE WHEN old.compartment_id IS NULL AND EXISTS(SELECT 1 FROM memories_fts_docsize WHERE id=old.rowid) THEN 1 ELSE 0 END)+(new.compartment_id IS NULL) WHERE id=1;
    INSERT INTO memories_fts(memories_fts,rowid,content) SELECT 'delete',old.rowid,old.content WHERE old.compartment_id IS NULL;
    INSERT INTO memories_fts(rowid,content) SELECT new.rowid,new.content WHERE new.compartment_id IS NULL;
   END;
  "###)?;
    } else {
        conn.execute_batch(
            r###"
		DROP TRIGGER IF EXISTS memories_ai;
		DROP TRIGGER IF EXISTS memories_ad;
		DROP TRIGGER IF EXISTS memories_au;

		CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
			INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
			UPDATE memories_fts_state
			 SET memory_count = CASE WHEN memory_count < 0 THEN -1 ELSE memory_count + 1 END,
			     indexed_count = CASE WHEN indexed_count < 0 THEN 0 ELSE indexed_count + 1 END,
			     updated_at = datetime('now')
			 WHERE id = 1;
		END;

		CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
			UPDATE memories_fts_state
			 SET memory_count = CASE WHEN memory_count < 0 THEN -1 ELSE MAX(0, memory_count - 1) END,
			     indexed_count = CASE
					WHEN indexed_count < 0 THEN 0
					ELSE MAX(0, indexed_count - CASE WHEN EXISTS(
						SELECT 1 FROM memories_fts_docsize WHERE id = old.rowid
					) THEN 1 ELSE 0 END)
				END,
			     updated_at = datetime('now')
			 WHERE id = 1;
			INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.rowid, old.content);
		END;

		CREATE TRIGGER memories_au AFTER UPDATE OF content ON memories BEGIN
			UPDATE memories_fts_state
			 SET indexed_count = CASE
					WHEN indexed_count < 0 THEN CASE WHEN EXISTS(
						SELECT 1 FROM memories_fts_docsize WHERE id = old.rowid
					) THEN 0 ELSE 1 END
					ELSE indexed_count + CASE WHEN EXISTS(
						SELECT 1 FROM memories_fts_docsize WHERE id = old.rowid
					) THEN 0 ELSE 1 END
				END,
				 updated_at = datetime('now')
			 WHERE id = 1;
			INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.rowid, old.content);
			INSERT INTO memories_fts(rowid, content) VALUES (new.rowid, new.content);
		END;
	"###,
        )?;
    }
    Ok(())
}
