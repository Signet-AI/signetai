import type { MigrationDb } from "../contract";

export function seedOrganizationUpgrade(db: MigrationDb): void {
	for (const sql of [
		"INSERT INTO agents(id,name,created_at,updated_at) VALUES('alice','Alice','then','then'),('bob','Bob','then','then')",
		"INSERT INTO memories(id,agent_id,content,content_hash,created_at,updated_at) VALUES('memory-a','alice','alpha','hash-a','then','then'),('memory-b','bob','beta','hash-b','then','then')",
		"INSERT INTO session_transcripts(session_key,content,agent_id,created_at) VALUES('one','x','alice','then'),('shared','x','alice','then'),('shared','y','bob','then')",
		"INSERT INTO session_checkpoints(id,session_key,harness,trigger,digest,prompt_count,created_at) VALUES('a','one','test','test','x',1,'then'),('b','shared','test','test','y',1,'then')",
		`INSERT INTO entities(id,name,entity_type,agent_id,created_at,updated_at,proposal_evidence) VALUES('entity-a','Alpha','project','alice','then','then','["memory:memory-a","transcript:one"]')`,
		"INSERT INTO embeddings(id,source_type,source_id,content_hash,vector,dimensions,chunk_text,created_at,agent_id) VALUES('vector-a','memory','memory-a','hash-a',X'01020304',1,'alpha','then',NULL)",
		"INSERT INTO memory_history(id,memory_id,event,changed_by,created_at) VALUES('history-a','memory-a','created','alice','then')",
		`INSERT INTO memories_cold(archive_id,memory_id,agent_id,content,original_created_at,archived_at,original_row_json) VALUES('cold-a','memory-a','alice','alpha','then','then','{"agent_id":"alice","compartment_id":null}')`,
		"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,source_id,source_external_id,session_id,session_token,captured_at,updated_at) VALUES('alice','source.md','hash-source','source_import_test','source-a','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','one','token','then','then')",
		"INSERT INTO source_import_jobs(id,kind,agent_id,schema_id,adapter_version,state,created_at,updated_at) VALUES('import','import','alice','test',1,'completed','then','then')",
		"INSERT INTO source_import_files(id,job_id,source_id,agent_id,ordinal,name,managed_path,content_hash,state,created_at,updated_at) VALUES('file','import','imported-source','alice',0,'fixture.json','fixture.json','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','completed','then','then')",
		"INSERT INTO api_keys(id,prefix,name,key_hash,role,scope_json,permissions_json,created_at) VALUES('legacy-key','prefix','Legacy','hash','admin','{}','[]','then')",
		"INSERT INTO memory_head_entries(entry_id,agent_id,canonical_text,entry_hash,status,first_revision,last_revision,created_at,updated_at) VALUES('meeting','alice','Meeting','hash','active',1,1,'then','then')",
		"INSERT INTO memory_head_revisions(id,agent_id,revision,content,content_hash,rendered_token_count,pass_id,base_revision,base_hash,created_at) VALUES('head','alice',1,'Meeting','hash',1,'pass',0,'','then')",
		"INSERT INTO memory_head_revision_entries(agent_id,revision,entry_id,ordinal,operation,provenance_json) VALUES('alice',1,'meeting',0,'add','[]')",
	])
		db.prepare(sql).run();
}
