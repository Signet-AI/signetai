import type { WriteDb } from "../src/db/owner/accessor";

export function seedColdCopy(db: WriteDb, id: string, reason: string, coldSourceId?: string): void {
	db.prepare(`INSERT INTO memories_cold (archive_id,memory_id,type,content,original_created_at,archived_at,archived_reason,
		cold_source_id,agent_id,source_id,source_type,project,compartment_id,author_user_id,provenance_resolved,original_row_json)
		SELECT ?,id,type,content,created_at,created_at,?,?,agent_id,source_id,source_type,project,compartment_id,author_user_id,1,
		json_object('version',version) FROM memories WHERE id=?`).run(
		crypto.randomUUID(),
		reason,
		coldSourceId ?? null,
		id,
	);
}
