import assert from "node:assert/strict";
import type { Connection } from "../../../platform/core/binding/index";
import common from "./coverage-common-fixture.json";
import inventory from "./inventory.json";
const digest = "0".repeat(64);
const extra: Record<string, string> = {
	aggregate_evidence_sources:
		"(aggregate_memory_id,source_kind,source_id,agent_id,created_at) VALUES (?1||'-mem','memory',?1||'-source-mem',?1,?2)",
	aggregate_memory_sources:
		"(aggregate_memory_id,source_memory_id,agent_id,created_at) VALUES (?1||'-mem',?1||'-source-mem',?1,?2)",
	audit_events: "(id,at,action,agent_id,outcome) VALUES (?1||'-audit-fixture',?2,'fixture',?1,'ok')",
	classification_assignments:
		"(target_kind,target_id,agent_id,classification_id,applied_at) VALUES ('agent',?1,?1,'fixture-label',?2)",
	derived_memory_sources:
		"(derived_memory_id,source_kind,source_id,agent_id,created_at) VALUES (?1||'-mem','memory',?1||'-source-mem',?1,?2)",
	document_import_jobs:
		"(id,agent_id,source_id,author_credential,labels_json,created_at) VALUES (?1||'-document-import',?1,'shared-doc-import','system','[]',?2)",
	document_memories: "(document_id,memory_id) VALUES (?1||'-doc',?1||'-mem'||substr(?2,1,0))",
	embeddings:
		"(id,content_hash,vector,dimensions,source_type,source_id,chunk_text,created_at,agent_id) VALUES (?1||'-embedding',?1||'-hash',zeroblob(3072),768,'memory',?1||'-source-mem','vector',?2,?1)",
	entity_communities: "(id,agent_id) VALUES (?1||'-community',?1||substr(?2,1,0))",
	entity_cooccurrence:
		"(agent_id,source_entity_id,target_entity_id,updated_at,created_at) VALUES (?1,?1||'-a',?1||'-b',?2,?2)",
	entity_dependency_history:
		"(id,dependency_id,source_entity_id,target_entity_id,agent_id,dependency_type,event,changed_by,reason,created_at) VALUES (?1||'-dep-history',?1||'-edge',?1||'-a',?1||'-b',?1,'related_to','created','fixture','fixture',?2)",
	entity_retrieval_stats: "(agent_id,entity_id,updated_at,created_at) VALUES (?1,?1||'-a',?2,?2)",
	hook_transcript_uploads: `(id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,storage_state,created_at,updated_at) VALUES (?1||'-hook',?1,?1,'local',?1,'codex','a-first','${digest}','sealed',?2,?2)`,
	hook_transcript_chunks:
		"(agent_id,file_id,generation,byte_offset,checksum,content) VALUES (?1,?1||'-hook',0,0,?2,CAST(?1 AS BLOB))",
	hook_transcript_heads: `(agent_id,session_key,principal_id,harness,upload_id,size_bytes,sha256) VALUES (?1,'a-first',?1,'codex',?1||'-hook',0,'${digest}'||substr(?2,1,0))`,
	hook_transcript_receipts: `(id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,size_bytes,result_json,consumed_at) VALUES (?1||'-receipt',?1,?1,'local',?1,'codex','a-first','${digest}',0,'{}',?2)`,
	import_content_registry: `(agent_id,source_id,content_hash,author_credential) VALUES (?1,'fixture-registry','${digest}'||substr(?2,1,0),'system')`,
	imported_source_lifecycle:
		"(id,source_id,agent_id,status,reason,removed_at,created_at,updated_at) VALUES (?1||'-source-log','shared-import',?1,'reviewed','fixture',?2,?2,?2)",
	legacy_markdown_chunks:
		"(file_path,chunk_hash,chunk_index,memory_id,created_at) VALUES (?1||'-legacy-path','fixture',0,?1||'-mem',?2)",
	memories_cold:
		"(archive_id,memory_id,content,agent_id,original_created_at,archived_at) VALUES (?1||'-cold',?1||'-old-mem','cold evidence',?1,?2,?2)",
	memory_entity_mentions: "(memory_id,entity_id,agent_id) VALUES (?1||'-mem',?1||'-a',?1||substr(?2,1,0))",
	memory_head_entries:
		"(id,entry_id,agent_id,canonical_text,entry_hash,status,first_revision,last_revision,created_at,updated_at) VALUES (?1||'-entry',?1||'-entry',?1,'entry','hash','active',1,1,?2,?2)",
	memory_head_publications:
		"(agent_id,revision,revision_id,status,created_at,completed_at) VALUES (?1,1,?1||'-rev','completed',?2,?2)",
	memory_head_revision_entries:
		"(agent_id,revision,entry_id,ordinal,operation,provenance_json) VALUES (?1,1,?1||'-entry',0,'add','[]'||substr(?2,1,0))",
	memory_search_telemetry:
		"(id,created_at,route,agent_id,query,filters_json,method,result_count,timings_json,results_json) VALUES (?1||'-search',?2,'fixture',?1,'fixture','{}','fts',0,'{}','[]')",
	memory_thread_heads:
		"(agent_id,thread_key,label,node_id,latest_at,sample,updated_at) VALUES (?1,'fixture','fixture',?1||'-summary-a',?2,'fixture',?2)",
	ontology_contradictions:
		"(id,agent_id,entity_name,aspect_name,claim_key,left_content,right_content,detector,reason,detected_at,created_at,updated_at) VALUES (?1||'-contradiction',?1,'A','traits','claim','left','right','lexical','fixture',?2,?2,?2)",
	ontology_proposals: "(id,agent_id,operation,payload) VALUES (?1||'-proposal',?1,'fixture','{}'||substr(?2,1,0))",
	path_feedback_events:
		"(id,agent_id,session_key,memory_id,path_hash,path_json,rating,created_at) VALUES (?1||'-feedback',?1,'a-first',?1||'-mem','fixture','[]',1,?2)",
	path_feedback_sessions: "(agent_id,session_key,created_at) VALUES (?1,'a-first',?2)",
	path_feedback_stats: "(agent_id,path_hash,path_json,created_at,updated_at) VALUES (?1,'fixture','[]',?2,?2)",
	session_context_epochs: "(agent_id,session_key,context_epoch,reason) VALUES (?1,'a-first',1,?2)",
	session_extract_cursors: "(agent_id,session_key,last_extract_at) VALUES (?1,'a-first',?2)",
	session_memories:
		"(id,agent_id,session_key,memory_id,source,final_score,rank,was_injected,created_at) VALUES (?1||'-session-memory',?1,'a-first',?1||'-mem','fixture',1,1,1,?2)",
	session_recall_events:
		"(agent_id,session_key,context_epoch,item_kind,item_id,surface,mode,created_at) VALUES (?1,'a-first',1,'memory',?1||'-mem','fixture','fixture',?2)",
	session_scores: "(id,agent_id,session_key,score,created_at) VALUES (?1||'-score',?1,'a-first',1,?2)",
	session_summaries:
		"(id,agent_id,kind,content,earliest_at,latest_at,session_key,created_at,depth) VALUES (?1||'-summary-a',?1,'session','summary',?2,?2,'summary-only',?2,0),(?1||'-summary-b',?1,'arc','summary',?2,?2,'summary-only',?2,1)",
	session_summary_children: "(parent_id,child_id,ordinal) VALUES (?1||'-summary-b',?1||'-summary-a',length(?2))",
	session_summary_memories: "(summary_id,memory_id) VALUES (?1||'-summary-a',?1||'-mem'||substr(?2,1,0))",
	session_transcript_deletions:
		"(agent_id,session_key,watermark,hard,phase) VALUES (?1,'fixture-completed',?2,1,'complete')",
	session_transcript_delete_files: "(agent_id,session_key,generation,path,done) VALUES (?1,'fixture-completed',1,?2,1)",
	session_transcript_deleted_prefixes:
		"(agent_id,session_key,generation,origin,record_count,record_hash) VALUES (?1,'fixture-completed',1,'row',1,?2)",
	session_transcript_deleted_positions:
		"(agent_id,session_key,generation,origin,position,record_hash) VALUES (?1,'fixture-completed',1,'row',1,?2)",
	session_transcript_deleted_sources:
		"(agent_id,session_key,generation,kind,id) VALUES (?1,'fixture-completed',1,'transcript',?2)",
	skill_meta: "(entity_id,agent_id,source,installed_at,fs_path) VALUES (?1||'-skill-entity',?1,'fixture',?2,'fixture')",
	task_meta: "(entity_id,agent_id,status) VALUES (?1||'-task-entity',?1,'pending'||substr(?2,1,0))",
	users:
		"(id,username,display_name,role,personal_agent_id,default_read_agent_id) VALUES (?1||'-user',?1,?2,'member',?1,?1)",
};
export function seedExtra(db: Connection, id: string, now: string) {
	const add = (statement: string) => {
		try {
			db.prepare(statement).run(id, now);
		} catch (error) {
			throw new Error(`${id} ${statement}: ${error}`);
		}
	};
	db.exec("INSERT OR IGNORE INTO classifications(id,name) VALUES ('fixture-label','Fixture')");
	add(
		"INSERT INTO memories(id,agent_id,content,created_at,updated_at) VALUES (?1||'-source-mem',?1,'fixture',?2,?2),(?1||'-memory',?1,'fixture',?2,?2)",
	);
	for (const sql of common.graph) add(sql);
	add(
		"INSERT INTO entities(id,name,entity_type,agent_id,created_at,updated_at) VALUES (?1||'-skill-entity','fixture-skill','skill',?1,?2,?2),(?1||'-task-entity','fixture-task','task',?1,?2,?2)",
	);
	for (const [table, values] of Object.entries(common.scoped)) add(`INSERT INTO ${table} ${values}`);
	for (const [table, values] of Object.entries(extra))
		if (table !== "classification_assignments") add(`INSERT INTO ${table} ${values}`);
	const partition = id === "victim" ? 1501 : 1502;
	const rowid = db.prepare("SELECT rowid FROM memories WHERE id=?").get<{ rowid: number }>(`${id}-source-mem`)?.rowid;
	assert.notEqual(rowid, undefined);
	db.prepare(
		"INSERT INTO fts_shard_keys(id,base,generation,fingerprint,agent_id,visibility,row_count) VALUES (?1,'memories_fts',1,?2,?2,'global',1)",
	).run(partition, id);
	db.exec(`CREATE VIRTUAL TABLE memories_fts__admission_${partition} USING fts5(content)`);
	db.prepare(`INSERT INTO memories_fts__admission_${partition}(rowid,content) VALUES (?1,?2)`).run(rowid, id);
	db.prepare("INSERT INTO fts_shard_members(base,generation,rowid,partition_id) VALUES ('memories_fts',1,?1,?2)").run(
		rowid,
		partition,
	);
	db.prepare("INSERT INTO fts_shard_repair_partitions(base,generation,partition_id) VALUES ('memories_fts',1,?1)").run(
		partition,
	);
	db.prepare(
		"INSERT INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,in_flight_jobs) VALUES ('memories_fts',?1,?2,?2,'global','[]')",
	).run(rowid, id);
	if (id === "victim")
		db.prepare("INSERT OR IGNORE INTO fts_shard_dirty(base,rowid) VALUES ('memories_fts',?1)").run(rowid);
	db.prepare("INSERT INTO vec_embeddings(id,embedding) SELECT id,vector FROM embeddings WHERE agent_id=?").run(id);
	db.prepare(
		"INSERT INTO vector_shard_keys(id,projection,generation,fingerprint,agent_id,visibility,in_flight_jobs) VALUES (?1,'vec_embeddings',1,?2,?2,'global','[]')",
	).run(partition, id);
	add(`INSERT INTO classification_assignments ${extra.classification_assignments}`);
}
type InventoryRead = Map<string, Record<string, unknown>[]>;

export function selection(db: Connection, id: string) {
	const partition = id === "victim" ? 1501 : 1502;
	const vector = db.prepare("SELECT rowid FROM embeddings WHERE id=?").get<{ rowid: number }>(`${id}-embedding`)?.rowid;
	assert(typeof vector === "number");
	const overridden: Record<string, readonly [string, string | number]> = {
		agents: ["id=?", id],
		agent_purge_progress: ["agent_id=?", id === "victim" ? id : "peer-control"],
		document_memories: ["document_id=?", `${id}-doc`],
		legacy_markdown_chunks: ["file_path=?", `${id}-legacy-path`],
		fts_shard_keys: ["id=?", partition],
		fts_shard_members: ["partition_id=?", partition],
		fts_shard_repair_partitions: ["partition_id=?", partition],
		fts_shard_pending: ["fingerprint=?", id],
		fts_shard_pending_rows: ["fingerprint=?", id],
		memory_jobs: ["id=?", `${id}-job`],
		org_jobs: ["id=?", id === "victim" ? "daemon-kill-mid-purge" : "peer-purge-fixture"],
		relations: ["id=?", `${id}-rel`],
		session_summary_children: ["parent_id=?", `${id}-summary-b`],
		session_summary_memories: ["summary_id=?", `${id}-summary-a`],
		users: ["id=?", `${id}-user`],
		vector_shard_keys: ["id=?", partition],
		vec_embeddings: ["rowid=?", vector],
		audit_events: ["id=?", `${id}-audit-fixture`],
	};
	assert.equal(new Set(inventory).size, 123);
	return (r: Connection): InventoryRead =>
		new Map(
			inventory.map((table) => {
				const [where, value] = overridden[table] ?? ["agent_id=?", id];
				if (
					table === "vec_embeddings" &&
					r.prepare("SELECT name FROM pragma_table_info('vec_embeddings') WHERE name='id'").get()
				) {
					return [
						table,
						r
							.prepare("SELECT embedding FROM vec_embeddings WHERE id=?")
							.all<Record<string, unknown>>(`${id}-embedding`),
					] as const;
				}
				try {
					return [
						table,
						r
							.prepare(`SELECT ${table === "vec_embeddings" ? "embedding" : "*"} FROM ${table} WHERE ${where}`)
							.all<Record<string, unknown>>(value)
							.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
					] as const;
				} catch (error) {
					throw new Error(`select ${table}: ${error}`);
				}
			}),
		);
}
export function verifyAll(
	targetBefore: InventoryRead,
	peerBefore: InventoryRead,
	targetAfter: InventoryRead,
	peerAfter: InventoryRead,
) {
	const targetResidue: string[] = [],
		peerChanges: string[] = [];
	for (const table of inventory) {
		assert(targetBefore.get(table)?.length, `missing target fixture: ${table}`);
		assert(peerBefore.get(table)?.length, `missing peer fixture: ${table}`);
		try {
			assert.deepEqual(peerAfter.get(table), peerBefore.get(table));
		} catch {
			peerChanges.push(table);
		}
		const after = targetAfter.get(table) ?? [];
		if (table === "users") {
			assert.deepEqual(
				after,
				targetBefore.get(table)?.map((r) => ({ ...r, personal_agent_id: null, default_read_agent_id: null })),
			);
		} else if (table === "audit_events") {
			assert.deepEqual(after, targetBefore.get(table));
		} else if (table === "agent_purge_progress") {
			assert.equal(after[0]?.phase, "complete");
		} else if (table === "org_jobs") {
			assert.equal(after[0]?.status, "complete");
		} else if (after.length) targetResidue.push(table);
	}
	assert.deepEqual({ targetResidue, peerChanges }, { targetResidue: [], peerChanges: [] });
	console.log(
		JSON.stringify({
			pairedInventory: inventory.length,
			checkedPeer: inventory.length,
			handledControlPlane: ["audit_events", "agent_purge_progress", "org_jobs", "users"],
		}),
	);
}
