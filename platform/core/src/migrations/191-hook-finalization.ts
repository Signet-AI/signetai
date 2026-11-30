import type { MigrationArtifacts, MigrationDb } from "./contract";

export const artifacts: MigrationArtifacts = {
	columns: [{ table: "hook_transcript_heads", column: "ever_finalized" }],
};

export function up(db: MigrationDb): void {
	const columns = db.prepare("PRAGMA table_info(hook_transcript_heads)").all();
	if (!columns.length) return;
	if (!columns.some((column) => column.name === "ever_finalized"))
		db.exec(
			"ALTER TABLE hook_transcript_heads ADD COLUMN ever_finalized INTEGER NOT NULL DEFAULT 0 CHECK (ever_finalized IN (0,1))",
		);
	db.exec("UPDATE hook_transcript_heads SET ever_finalized = 1 WHERE closed = 1");
	const transcriptColumns = db.prepare("PRAGMA table_info(session_transcripts)").all();
	if (
		["agent_id", "session_key", "completed_at"].every((name) =>
			transcriptColumns.some((column) => column.name === name),
		)
	)
		db.exec(
			"UPDATE hook_transcript_heads SET ever_finalized = 1 WHERE EXISTS (SELECT 1 FROM session_transcripts t WHERE t.agent_id = hook_transcript_heads.agent_id AND t.session_key = hook_transcript_heads.session_key AND t.completed_at IS NOT NULL)",
		);
	db.exec(`
		CREATE TRIGGER IF NOT EXISTS hook_head_finalized_insert AFTER INSERT ON hook_transcript_heads WHEN NEW.closed = 1 AND NEW.ever_finalized = 0 BEGIN
			UPDATE hook_transcript_heads SET ever_finalized = 1 WHERE agent_id = NEW.agent_id AND session_key = NEW.session_key;
		END;
		CREATE TRIGGER IF NOT EXISTS hook_head_finalized_update AFTER UPDATE ON hook_transcript_heads WHEN (OLD.ever_finalized = 1 OR NEW.closed = 1) AND NEW.ever_finalized = 0 BEGIN
			UPDATE hook_transcript_heads SET ever_finalized = 1 WHERE agent_id = NEW.agent_id AND session_key = NEW.session_key;
		END;
	`);
}
