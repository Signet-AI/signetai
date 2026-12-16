PRAGMA foreign_keys=OFF;
BEGIN;
CREATE TABLE schema_migrations (
			version INTEGER PRIMARY KEY,
			applied_at TEXT NOT NULL,
			checksum TEXT NOT NULL
		);
CREATE TABLE schema_migrations_audit (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			version INTEGER NOT NULL,
			applied_at TEXT NOT NULL,
			duration_ms INTEGER,
			checksum TEXT
		);
CREATE TABLE conversations (
			id TEXT PRIMARY KEY,
			session_id TEXT NOT NULL,
			harness TEXT NOT NULL,
			started_at TEXT NOT NULL,
			ended_at TEXT,
			summary TEXT,
			topics TEXT,
			decisions TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			updated_by TEXT NOT NULL,
			vector_clock TEXT NOT NULL DEFAULT '{}',
			version INTEGER DEFAULT 1,
			manual_override INTEGER DEFAULT 0
		);
CREATE TABLE memories (
			id TEXT PRIMARY KEY,
			type TEXT NOT NULL DEFAULT 'fact',
			category TEXT,
			content TEXT NOT NULL,
			confidence REAL DEFAULT 1.0,
			importance REAL DEFAULT 0.5,
			source_id TEXT,
			source_type TEXT,
			tags TEXT,
			who TEXT,
			why TEXT,
			project TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			updated_by TEXT NOT NULL DEFAULT 'system',
			last_accessed TEXT,
			access_count INTEGER DEFAULT 0,
			vector_clock TEXT NOT NULL DEFAULT '{}',
			version INTEGER DEFAULT 1,
			manual_override INTEGER DEFAULT 0,
			pinned INTEGER DEFAULT 0
		, content_hash TEXT, normalized_content TEXT, is_deleted INTEGER DEFAULT 0, deleted_at TEXT, extraction_status TEXT DEFAULT 'none', embedding_model TEXT, extraction_model TEXT, update_count INTEGER DEFAULT 0, idempotency_key TEXT, runtime_path TEXT, source_path TEXT, source_section TEXT, scope TEXT DEFAULT NULL, agent_id TEXT DEFAULT 'default', visibility TEXT DEFAULT 'global');
CREATE TABLE embeddings (
			id TEXT PRIMARY KEY,
			content_hash TEXT NOT NULL UNIQUE,
			vector BLOB NOT NULL,
			dimensions INTEGER NOT NULL,
			source_type TEXT NOT NULL,
			source_id TEXT NOT NULL,
			chunk_text TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
CREATE VIRTUAL TABLE vec_embeddings USING vec0(
				embedding FLOAT[768]
			);
CREATE VIRTUAL TABLE memories_fts USING fts5(
			content,
			content='memories',
			content_rowid='rowid',
			tokenize='porter unicode61'
		);
CREATE TABLE memories_fts_state (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			memory_count INTEGER NOT NULL,
			indexed_count INTEGER NOT NULL,
			updated_at TEXT NOT NULL
		);
CREATE TABLE memory_history (
			id TEXT PRIMARY KEY,
			memory_id TEXT NOT NULL,
			event TEXT NOT NULL,
			old_content TEXT,
			new_content TEXT,
			changed_by TEXT NOT NULL,
			reason TEXT,
			metadata TEXT,
			created_at TEXT NOT NULL, actor_type TEXT, session_id TEXT, request_id TEXT,
			FOREIGN KEY (memory_id) REFERENCES memories(id)
		);
CREATE TABLE entities (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL UNIQUE,
			entity_type TEXT NOT NULL,
			description TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		, canonical_name TEXT, mentions INTEGER DEFAULT 0, embedding BLOB, agent_id TEXT NOT NULL DEFAULT 'default', pinned INTEGER NOT NULL DEFAULT 0, pinned_at TEXT, last_synthesized_at TEXT, community_id TEXT REFERENCES entity_communities(id));
CREATE TABLE relations (
			id TEXT PRIMARY KEY,
			source_entity_id TEXT NOT NULL,
			target_entity_id TEXT NOT NULL,
			relation_type TEXT NOT NULL,
			strength REAL DEFAULT 1.0,
			metadata TEXT,
			created_at TEXT NOT NULL, mentions INTEGER DEFAULT 1, confidence REAL DEFAULT 0.5, updated_at TEXT,
			FOREIGN KEY (source_entity_id) REFERENCES entities(id),
			FOREIGN KEY (target_entity_id) REFERENCES entities(id)
		);
CREATE TABLE memory_entity_mentions (
			memory_id TEXT NOT NULL,
			entity_id TEXT NOT NULL, mention_text TEXT, confidence REAL, created_at TEXT,
			PRIMARY KEY (memory_id, entity_id),
			FOREIGN KEY (memory_id) REFERENCES memories(id),
			FOREIGN KEY (entity_id) REFERENCES entities(id)
		);
CREATE TABLE documents (
			id TEXT PRIMARY KEY,
			source_url TEXT,
			source_type TEXT NOT NULL,
			content_type TEXT,
			content_hash TEXT,
			title TEXT,
			raw_content TEXT,
			status TEXT NOT NULL DEFAULT 'queued',
			error TEXT,
			connector_id TEXT,
			chunk_count INTEGER NOT NULL DEFAULT 0,
			memory_count INTEGER NOT NULL DEFAULT 0,
			metadata_json TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			completed_at TEXT
		);
CREATE TABLE document_memories (
			document_id TEXT NOT NULL REFERENCES documents(id),
			memory_id TEXT NOT NULL REFERENCES memories(id),
			chunk_index INTEGER,
			PRIMARY KEY (document_id, memory_id)
		);
CREATE TABLE connectors (
			id TEXT PRIMARY KEY,
			provider TEXT NOT NULL,
			display_name TEXT,
			config_json TEXT NOT NULL,
			cursor_json TEXT,
			status TEXT NOT NULL DEFAULT 'idle',
			last_sync_at TEXT,
			last_error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
CREATE TABLE summary_jobs (
			id TEXT PRIMARY KEY,
			session_key TEXT,
			harness TEXT NOT NULL,
			project TEXT,
			transcript TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending',
			result TEXT,
			attempts INTEGER DEFAULT 0,
			max_attempts INTEGER DEFAULT 3,
			created_at TEXT NOT NULL,
			completed_at TEXT,
			error TEXT
		, agent_id TEXT NOT NULL DEFAULT 'default', session_id TEXT, trigger TEXT NOT NULL DEFAULT 'session_end', captured_at TEXT, started_at TEXT, ended_at TEXT);
CREATE TABLE umap_cache (
			id INTEGER PRIMARY KEY,
			dimensions INTEGER NOT NULL,
			embedding_count INTEGER NOT NULL,
			payload TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
CREATE TABLE session_scores (
			id TEXT PRIMARY KEY,
			session_key TEXT NOT NULL,
			project TEXT,
			harness TEXT,
			score REAL NOT NULL,
			memories_recalled INTEGER,
			memories_used INTEGER,
			novel_context_count INTEGER,
			reasoning TEXT,
			created_at TEXT NOT NULL
		, confidence REAL, continuity_reasoning TEXT, agent_id TEXT NOT NULL DEFAULT 'default');
CREATE TABLE scheduled_tasks (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			prompt TEXT NOT NULL,
			cron_expression TEXT NOT NULL,
			harness TEXT NOT NULL,
			working_directory TEXT,
			enabled INTEGER NOT NULL DEFAULT 1,
			last_run_at TEXT,
			next_run_at TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		, skill_name TEXT, skill_mode TEXT
			 CHECK (skill_mode IN ('inject', 'slash') OR skill_mode IS NULL));
CREATE TABLE task_runs (
			id TEXT PRIMARY KEY,
			task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
			status TEXT NOT NULL DEFAULT 'pending',
			started_at TEXT NOT NULL,
			completed_at TEXT,
			exit_code INTEGER,
			stdout TEXT,
			stderr TEXT,
			error TEXT
		);
CREATE TABLE ingestion_jobs (
			id TEXT PRIMARY KEY,
			source_path TEXT NOT NULL,
			source_type TEXT NOT NULL,
			file_hash TEXT,
			status TEXT NOT NULL DEFAULT 'pending',
			chunks_total INTEGER DEFAULT 0,
			chunks_processed INTEGER DEFAULT 0,
			memories_created INTEGER DEFAULT 0,
			started_at TEXT NOT NULL,
			completed_at TEXT,
			error TEXT
		);
CREATE TABLE telemetry_events (
			id TEXT PRIMARY KEY,
			event TEXT NOT NULL,
			timestamp TEXT NOT NULL,
			properties TEXT NOT NULL,
			sent_to_posthog INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		);
CREATE TABLE session_checkpoints (
			id TEXT PRIMARY KEY,
			session_key TEXT NOT NULL,
			harness TEXT NOT NULL,
			project TEXT,
			project_normalized TEXT,
			trigger TEXT NOT NULL,
			digest TEXT NOT NULL,
			prompt_count INTEGER NOT NULL,
			memory_queries TEXT,
			recent_remembers TEXT,
			created_at TEXT NOT NULL
		, focal_entity_ids TEXT, focal_entity_names TEXT, active_aspect_ids TEXT, surfaced_constraint_count INTEGER, traversal_memory_count INTEGER);
CREATE TABLE skill_meta (
			entity_id     TEXT PRIMARY KEY REFERENCES entities(id),
			agent_id      TEXT NOT NULL DEFAULT 'default',
			version       TEXT,
			author        TEXT,
			license       TEXT,
			source        TEXT NOT NULL,
			role          TEXT NOT NULL DEFAULT 'utility',
			triggers      TEXT,
			tags          TEXT,
			permissions   TEXT,
			enriched      INTEGER DEFAULT 0,
			installed_at  TEXT NOT NULL,
			last_used_at  TEXT,
			use_count     INTEGER DEFAULT 0,
			importance    REAL DEFAULT 0.7,
			decay_rate    REAL DEFAULT 0.99,
			fs_path       TEXT NOT NULL,
			uninstalled_at TEXT,
			created_at    TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
		);
CREATE TABLE entity_aspects (
			id             TEXT PRIMARY KEY,
			entity_id      TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
			agent_id       TEXT NOT NULL DEFAULT 'default',
			name           TEXT NOT NULL,
			canonical_name TEXT NOT NULL,
			weight         REAL NOT NULL DEFAULT 0.5,
			created_at     TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
			UNIQUE(entity_id, canonical_name)
		);
CREATE TABLE entity_attributes (
			id                 TEXT PRIMARY KEY,
			aspect_id          TEXT REFERENCES entity_aspects(id) ON DELETE SET NULL,
			agent_id           TEXT NOT NULL DEFAULT 'default',
			memory_id          TEXT REFERENCES memories(id) ON DELETE SET NULL,
			kind               TEXT NOT NULL,
			content            TEXT NOT NULL,
			normalized_content TEXT NOT NULL,
			confidence         REAL NOT NULL DEFAULT 0.0,
			importance         REAL NOT NULL DEFAULT 0.5,
			status             TEXT NOT NULL DEFAULT 'active',
			superseded_by      TEXT,
			created_at         TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
		, claim_key TEXT, group_key TEXT);
CREATE TABLE entity_dependencies (
			id                TEXT PRIMARY KEY,
			source_entity_id  TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
			target_entity_id  TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
			agent_id          TEXT NOT NULL DEFAULT 'default',
			aspect_id         TEXT REFERENCES entity_aspects(id) ON DELETE SET NULL,
			dependency_type   TEXT NOT NULL,
			strength          REAL NOT NULL DEFAULT 0.5,
			created_at        TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
		, reason TEXT, confidence REAL DEFAULT 0.7);
CREATE TABLE task_meta (
			entity_id        TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
			agent_id         TEXT NOT NULL DEFAULT 'default',
			status           TEXT NOT NULL,
			expires_at       TEXT,
			retention_until  TEXT,
			completed_at     TEXT,
			updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
		);
CREATE TABLE memories_cold (
			archive_id TEXT PRIMARY KEY,
			memory_id TEXT NOT NULL,
			type TEXT DEFAULT 'fact',
			category TEXT,
			content TEXT NOT NULL,
			confidence REAL DEFAULT 1.0,
			importance REAL DEFAULT 0.5,
			source_id TEXT,
			source_type TEXT,
			tags TEXT,
			who TEXT,
			why TEXT,
			project TEXT,
			content_hash TEXT,
			normalized_content TEXT,
			extraction_status TEXT,
			embedding_model TEXT,
			extraction_model TEXT,
			update_count INTEGER DEFAULT 0,
			original_created_at TEXT NOT NULL,
			archived_at TEXT NOT NULL,
			archived_reason TEXT,
			cold_source_id TEXT,
			agent_id TEXT NOT NULL DEFAULT 'default',
			original_row_json TEXT
		);
CREATE TABLE session_summaries (
			id TEXT PRIMARY KEY,
			project TEXT,
			depth INTEGER NOT NULL DEFAULT 0,
			kind TEXT NOT NULL CHECK(kind IN ('session', 'arc', 'epoch')),
			content TEXT NOT NULL,
			token_count INTEGER,
			earliest_at TEXT NOT NULL,
			latest_at TEXT NOT NULL,
			session_key TEXT,
			harness TEXT,
			agent_id TEXT NOT NULL DEFAULT 'default',
			created_at TEXT NOT NULL
		, source_type TEXT, source_ref TEXT, meta_json TEXT);
CREATE TABLE session_summary_children (
			parent_id TEXT NOT NULL REFERENCES session_summaries(id) ON DELETE CASCADE,
			child_id TEXT NOT NULL REFERENCES session_summaries(id) ON DELETE CASCADE,
			ordinal INTEGER NOT NULL,
			PRIMARY KEY (parent_id, child_id)
		);
CREATE TABLE session_summary_memories (
			summary_id TEXT NOT NULL REFERENCES session_summaries(id) ON DELETE CASCADE,
			memory_id TEXT NOT NULL,
			PRIMARY KEY (summary_id, memory_id)
		);
CREATE TABLE "memory_jobs" (
			id TEXT PRIMARY KEY,
			memory_id TEXT,
			job_type TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending',
			payload TEXT,
			result TEXT,
			attempts INTEGER DEFAULT 0,
			max_attempts INTEGER DEFAULT 3,
			leased_at TEXT,
			completed_at TEXT,
			failed_at TEXT,
			error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			document_id TEXT,
			FOREIGN KEY (memory_id) REFERENCES memories(id)
		);
CREATE VIRTUAL TABLE entities_fts USING fts5(
			name, canonical_name,
			content='entities', content_rowid='rowid'
		);
CREATE TABLE entity_communities (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			name TEXT,
			cohesion REAL DEFAULT 0.0,
			member_count INTEGER DEFAULT 0,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
CREATE TABLE memory_hints (
			id TEXT PRIMARY KEY,
			memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
			agent_id TEXT NOT NULL,
			hint TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			UNIQUE(memory_id, hint)
		);
CREATE VIRTUAL TABLE memory_hints_fts USING fts5(
			hint,
			content='memory_hints', content_rowid='rowid'
		);
CREATE TABLE path_feedback_events (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			memory_id TEXT NOT NULL,
			path_hash TEXT NOT NULL,
			path_json TEXT NOT NULL,
			rating REAL NOT NULL,
			reward REAL NOT NULL DEFAULT 0,
			reward_forward REAL NOT NULL DEFAULT 0,
			reward_update REAL NOT NULL DEFAULT 0,
			reward_downstream REAL NOT NULL DEFAULT 0,
			reward_dead_end REAL NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		);
CREATE TABLE path_feedback_stats (
			agent_id TEXT NOT NULL,
			path_hash TEXT NOT NULL,
			path_json TEXT NOT NULL,
			q_value REAL NOT NULL DEFAULT 0,
			sample_count INTEGER NOT NULL DEFAULT 0,
			positive_count INTEGER NOT NULL DEFAULT 0,
			negative_count INTEGER NOT NULL DEFAULT 0,
			neutral_count INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (agent_id, path_hash)
		);
CREATE TABLE entity_retrieval_stats (
			agent_id TEXT NOT NULL,
			entity_id TEXT NOT NULL,
			session_count INTEGER NOT NULL DEFAULT 0,
			last_session_key TEXT,
			updated_at TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (agent_id, entity_id)
		);
CREATE TABLE entity_cooccurrence (
			agent_id TEXT NOT NULL,
			source_entity_id TEXT NOT NULL,
			target_entity_id TEXT NOT NULL,
			session_count INTEGER NOT NULL DEFAULT 0,
			last_session_key TEXT,
			updated_at TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (agent_id, source_entity_id, target_entity_id)
		);
CREATE TABLE path_feedback_sessions (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (agent_id, session_key)
		);
CREATE TABLE "session_memories" (
			id TEXT PRIMARY KEY,
			session_key TEXT NOT NULL,
			agent_id TEXT NOT NULL DEFAULT 'default',
			memory_id TEXT NOT NULL,
			source TEXT NOT NULL,
			effective_score REAL,
			predictor_score REAL,
			final_score REAL NOT NULL,
			rank INTEGER NOT NULL,
			was_injected INTEGER NOT NULL,
			relevance_score REAL,
			fts_hit_count INTEGER NOT NULL DEFAULT 0,
			agent_preference TEXT,
			created_at TEXT NOT NULL,
			entity_slot INTEGER,
			aspect_slot INTEGER,
			is_constraint INTEGER NOT NULL DEFAULT 0,
			structural_density INTEGER,
			predictor_rank INTEGER,
			agent_relevance_score REAL,
			agent_feedback_count INTEGER DEFAULT 0,
			path_json TEXT,
			UNIQUE(session_key, agent_id, memory_id)
		);
CREATE TABLE agents (
			id           TEXT PRIMARY KEY,
			name         TEXT,
			read_policy  TEXT NOT NULL DEFAULT 'isolated',
			policy_group TEXT,
			created_at   TEXT NOT NULL,
			updated_at   TEXT NOT NULL
		);
CREATE TABLE memory_md_heads (
			agent_id TEXT PRIMARY KEY,
			content TEXT NOT NULL DEFAULT '',
			content_hash TEXT NOT NULL DEFAULT '',
			revision INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL,
			lease_token TEXT,
			lease_owner TEXT,
			lease_expires_at TEXT
		);
CREATE TABLE "session_transcripts" (
			session_key TEXT NOT NULL,
			content TEXT NOT NULL,
			harness TEXT,
			project TEXT,
			agent_id TEXT NOT NULL DEFAULT 'default',
			created_at TEXT NOT NULL,
			updated_at TEXT,
			PRIMARY KEY (agent_id, session_key)
		);
CREATE VIRTUAL TABLE session_transcripts_fts USING fts5(
			content,
			content='session_transcripts',
			content_rowid='rowid'
		);
CREATE TABLE memory_thread_heads (
			agent_id TEXT NOT NULL DEFAULT 'default',
			thread_key TEXT NOT NULL,
			label TEXT NOT NULL,
			project TEXT,
			session_key TEXT,
			source_type TEXT NOT NULL DEFAULT 'summary',
			source_ref TEXT,
			harness TEXT,
			node_id TEXT NOT NULL,
			latest_at TEXT NOT NULL,
			sample TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (agent_id, thread_key)
		);
CREATE TABLE session_extract_cursors (
			session_key TEXT NOT NULL,
			agent_id TEXT NOT NULL DEFAULT 'default',
			last_offset INTEGER NOT NULL DEFAULT 0,
			last_extract_at TEXT NOT NULL,
			PRIMARY KEY (session_key, agent_id)
		);
CREATE TABLE entity_dependency_history (
			id                TEXT PRIMARY KEY,
			dependency_id     TEXT NOT NULL,
			source_entity_id  TEXT NOT NULL,
			target_entity_id  TEXT NOT NULL,
			agent_id          TEXT NOT NULL DEFAULT 'default',
			dependency_type   TEXT NOT NULL,
			event             TEXT NOT NULL,
			changed_by        TEXT NOT NULL,
			reason            TEXT NOT NULL,
			previous_reason   TEXT,
			metadata          TEXT,
			created_at        TEXT NOT NULL DEFAULT (datetime('now'))
		);
CREATE TABLE memory_artifacts (
			agent_id TEXT NOT NULL DEFAULT 'default',
			source_path TEXT NOT NULL,
			source_sha256 TEXT NOT NULL,
			source_kind TEXT NOT NULL,
			session_id TEXT NOT NULL,
			session_key TEXT,
			session_token TEXT NOT NULL,
			project TEXT,
			harness TEXT,
			captured_at TEXT NOT NULL,
			started_at TEXT,
			ended_at TEXT,
			manifest_path TEXT,
			source_node_id TEXT,
			memory_sentence TEXT,
			memory_sentence_quality TEXT,
			content TEXT NOT NULL DEFAULT '',
			updated_at TEXT NOT NULL,
			PRIMARY KEY (agent_id, source_path)
		);
CREATE TABLE memory_artifact_tombstones (
			agent_id TEXT NOT NULL DEFAULT 'default',
			session_token TEXT NOT NULL,
			removed_at TEXT NOT NULL,
			reason TEXT NOT NULL,
			removed_paths TEXT NOT NULL,
			PRIMARY KEY (agent_id, session_token)
		);
CREATE VIRTUAL TABLE memory_artifacts_fts USING fts5(
			content,
			source_path,
			content='memory_artifacts',
			content_rowid='rowid'
		);
CREATE TABLE skill_invocations (
			id          TEXT PRIMARY KEY,
			skill_name  TEXT NOT NULL,
			agent_id    TEXT NOT NULL DEFAULT 'default',
			source      TEXT NOT NULL CHECK(source IN ('agent','scheduler','api')),
			latency_ms  INTEGER NOT NULL,
			success     INTEGER NOT NULL DEFAULT 1,
			error_text  TEXT,
			created_at  TEXT NOT NULL DEFAULT (datetime('now'))
		);
CREATE TABLE task_scope_hints (
			task_id     TEXT PRIMARY KEY REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
			agent_id    TEXT NOT NULL DEFAULT 'default',
			created_at  TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
		);
CREATE TABLE dreaming_state (
			agent_id TEXT PRIMARY KEY NOT NULL,
			tokens_since_last_pass INTEGER NOT NULL DEFAULT 0,
			consecutive_failures INTEGER NOT NULL DEFAULT 0,
			last_pass_at TEXT,
			last_pass_id TEXT,
			last_pass_mode TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
CREATE TABLE dreaming_passes (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			mode TEXT NOT NULL DEFAULT 'incremental',
			status TEXT NOT NULL DEFAULT 'running',
			started_at TEXT NOT NULL DEFAULT (datetime('now')),
			completed_at TEXT,
			tokens_consumed INTEGER,
			mutations_applied INTEGER,
			mutations_skipped INTEGER,
			mutations_failed INTEGER,
			summary TEXT,
			error TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (1,1,'2026-01-02T03:04:05.000Z','-d014c92');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (2,2,'2026-01-02T03:04:05.000Z','-71a9d1c1');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (3,3,'2026-01-02T03:04:05.000Z','635f2097');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (4,4,'2026-01-02T03:04:05.000Z','-35c6442f');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (5,5,'2026-01-02T03:04:05.000Z','1530c8bd');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (6,6,'2026-01-02T03:04:05.000Z','3a33159f');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (7,7,'2026-01-02T03:04:05.000Z','-4b0d52ec');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (8,8,'2026-01-02T03:04:05.000Z','-79cf5945');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (9,9,'2026-01-02T03:04:05.000Z','-4a347442');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (10,10,'2026-01-02T03:04:05.000Z','6e5e6737');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (11,11,'2026-01-02T03:04:05.000Z','15eb8fd2');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (12,12,'2026-01-02T03:04:05.000Z','75b24315');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (13,13,'2026-01-02T03:04:05.000Z','398a4398');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (14,14,'2026-01-02T03:04:05.000Z','3e9bbb22');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (15,15,'2026-01-02T03:04:05.000Z','5285ad4c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (16,16,'2026-01-02T03:04:05.000Z','6426d25f');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (17,17,'2026-01-02T03:04:05.000Z','5bf4da36');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (18,18,'2026-01-02T03:04:05.000Z','6ece2334');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (19,19,'2026-01-02T03:04:05.000Z','4a276692');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (20,20,'2026-01-02T03:04:05.000Z','4049a640');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (21,21,'2026-01-02T03:04:05.000Z','3894d747');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (22,22,'2026-01-02T03:04:05.000Z','38d77059');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (23,23,'2026-01-02T03:04:05.000Z','-23d4e5da');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (24,24,'2026-01-02T03:04:05.000Z','-3c330f7b');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (25,25,'2026-01-02T03:04:05.000Z','15171f64');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (26,26,'2026-01-02T03:04:05.000Z','-6cef62bd');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (27,27,'2026-01-02T03:04:05.000Z','5542b7e1');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (28,28,'2026-01-02T03:04:05.000Z','-53defc7f');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (29,29,'2026-01-02T03:04:05.000Z','6a496e79');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (30,30,'2026-01-02T03:04:05.000Z','-6135fde6');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (31,31,'2026-01-02T03:04:05.000Z','-4e946b16');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (32,32,'2026-01-02T03:04:05.000Z','-157c9436');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (33,33,'2026-01-02T03:04:05.000Z','-5ac9ef46');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (34,34,'2026-01-02T03:04:05.000Z','-3dfb5523');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (35,35,'2026-01-02T03:04:05.000Z','7f3b4493');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (36,36,'2026-01-02T03:04:05.000Z','-5022638b');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (37,37,'2026-01-02T03:04:05.000Z','605b0033');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (38,38,'2026-01-02T03:04:05.000Z','4085fdf5');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (39,39,'2026-01-02T03:04:05.000Z','1949a050');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (40,40,'2026-01-02T03:04:05.000Z','-2f071b38');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (41,41,'2026-01-02T03:04:05.000Z','2e96f9f0');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (42,42,'2026-01-02T03:04:05.000Z','6872c81e');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (43,43,'2026-01-02T03:04:05.000Z','5af4646a');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (44,44,'2026-01-02T03:04:05.000Z','214c847');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (45,45,'2026-01-02T03:04:05.000Z','-5d5f176a');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (46,46,'2026-01-02T03:04:05.000Z','33a032be');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (47,47,'2026-01-02T03:04:05.000Z','60b05655');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (48,48,'2026-01-02T03:04:05.000Z','4cd50a46');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (49,49,'2026-01-02T03:04:05.000Z','564d0365');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (50,50,'2026-01-02T03:04:05.000Z','517e0c6a');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (51,51,'2026-01-02T03:04:05.000Z','7a43fc7e');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (52,52,'2026-01-02T03:04:05.000Z','69d82b53');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (53,53,'2026-01-02T03:04:05.000Z','-5a7c6575');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (54,54,'2026-01-02T03:04:05.000Z','-522ae341');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (55,55,'2026-01-02T03:04:05.000Z','-4723bda3');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (56,56,'2026-01-02T03:04:05.000Z','33cb359e');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (57,57,'2026-01-02T03:04:05.000Z','fe93341');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (58,58,'2026-01-02T03:04:05.000Z','-4a7c2cbe');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (59,59,'2026-01-02T03:04:05.000Z','5c4bb909');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (60,60,'2026-01-02T03:04:05.000Z','-3829300a');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (1,1,1,'2026-01-02T03:04:05.000Z',0,'-d014c92');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (2,2,2,'2026-01-02T03:04:05.000Z',0,'-71a9d1c1');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (3,3,3,'2026-01-02T03:04:05.000Z',0,'635f2097');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (4,4,4,'2026-01-02T03:04:05.000Z',0,'-35c6442f');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (5,5,5,'2026-01-02T03:04:05.000Z',0,'1530c8bd');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (6,6,6,'2026-01-02T03:04:05.000Z',0,'3a33159f');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (7,7,7,'2026-01-02T03:04:05.000Z',0,'-4b0d52ec');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (8,8,8,'2026-01-02T03:04:05.000Z',0,'-79cf5945');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (9,9,9,'2026-01-02T03:04:05.000Z',0,'-4a347442');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (10,10,10,'2026-01-02T03:04:05.000Z',0,'6e5e6737');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (11,11,11,'2026-01-02T03:04:05.000Z',0,'15eb8fd2');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (12,12,12,'2026-01-02T03:04:05.000Z',0,'75b24315');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (13,13,13,'2026-01-02T03:04:05.000Z',0,'398a4398');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (14,14,14,'2026-01-02T03:04:05.000Z',0,'3e9bbb22');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (15,15,15,'2026-01-02T03:04:05.000Z',0,'5285ad4c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (16,16,16,'2026-01-02T03:04:05.000Z',0,'6426d25f');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (17,17,17,'2026-01-02T03:04:05.000Z',0,'5bf4da36');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (18,18,18,'2026-01-02T03:04:05.000Z',0,'6ece2334');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (19,19,19,'2026-01-02T03:04:05.000Z',0,'4a276692');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (20,20,20,'2026-01-02T03:04:05.000Z',0,'4049a640');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (21,21,21,'2026-01-02T03:04:05.000Z',0,'3894d747');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (22,22,22,'2026-01-02T03:04:05.000Z',0,'38d77059');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (23,23,23,'2026-01-02T03:04:05.000Z',0,'-23d4e5da');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (24,24,24,'2026-01-02T03:04:05.000Z',0,'-3c330f7b');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (25,25,25,'2026-01-02T03:04:05.000Z',0,'15171f64');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (26,26,26,'2026-01-02T03:04:05.000Z',0,'-6cef62bd');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (27,27,27,'2026-01-02T03:04:05.000Z',0,'5542b7e1');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (28,28,28,'2026-01-02T03:04:05.000Z',0,'-53defc7f');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (29,29,29,'2026-01-02T03:04:05.000Z',0,'6a496e79');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (30,30,30,'2026-01-02T03:04:05.000Z',0,'-6135fde6');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (31,31,31,'2026-01-02T03:04:05.000Z',0,'-4e946b16');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (32,32,32,'2026-01-02T03:04:05.000Z',0,'-157c9436');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (33,33,33,'2026-01-02T03:04:05.000Z',0,'-5ac9ef46');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (34,34,34,'2026-01-02T03:04:05.000Z',0,'-3dfb5523');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (35,35,35,'2026-01-02T03:04:05.000Z',0,'7f3b4493');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (36,36,36,'2026-01-02T03:04:05.000Z',0,'-5022638b');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (37,37,37,'2026-01-02T03:04:05.000Z',0,'605b0033');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (38,38,38,'2026-01-02T03:04:05.000Z',0,'4085fdf5');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (39,39,39,'2026-01-02T03:04:05.000Z',0,'1949a050');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (40,40,40,'2026-01-02T03:04:05.000Z',0,'-2f071b38');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (41,41,41,'2026-01-02T03:04:05.000Z',0,'2e96f9f0');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (42,42,42,'2026-01-02T03:04:05.000Z',0,'6872c81e');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (43,43,43,'2026-01-02T03:04:05.000Z',0,'5af4646a');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (44,44,44,'2026-01-02T03:04:05.000Z',0,'214c847');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (45,45,45,'2026-01-02T03:04:05.000Z',0,'-5d5f176a');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (46,46,46,'2026-01-02T03:04:05.000Z',0,'33a032be');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (47,47,47,'2026-01-02T03:04:05.000Z',0,'60b05655');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (48,48,48,'2026-01-02T03:04:05.000Z',0,'4cd50a46');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (49,49,49,'2026-01-02T03:04:05.000Z',0,'564d0365');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (50,50,50,'2026-01-02T03:04:05.000Z',0,'517e0c6a');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (51,51,51,'2026-01-02T03:04:05.000Z',0,'7a43fc7e');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (52,52,52,'2026-01-02T03:04:05.000Z',0,'69d82b53');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (53,53,53,'2026-01-02T03:04:05.000Z',0,'-5a7c6575');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (54,54,54,'2026-01-02T03:04:05.000Z',0,'-522ae341');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (55,55,55,'2026-01-02T03:04:05.000Z',0,'-4723bda3');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (56,56,56,'2026-01-02T03:04:05.000Z',0,'33cb359e');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (57,57,57,'2026-01-02T03:04:05.000Z',0,'fe93341');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (58,58,58,'2026-01-02T03:04:05.000Z',0,'-4a7c2cbe');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (59,59,59,'2026-01-02T03:04:05.000Z',0,'5c4bb909');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (60,60,60,'2026-01-02T03:04:05.000Z',0,'-3829300a');
INSERT INTO "conversations" ("rowid","id","session_id","harness","started_at","ended_at","summary","topics","decisions","created_at","updated_at","updated_by","vector_clock","version","manual_override") VALUES (1,'conversation_0','session_0','codex','2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference','{}',1,0);
INSERT INTO "conversations" ("rowid","id","session_id","harness","started_at","ended_at","summary","topics","decisions","created_at","updated_at","updated_by","vector_clock","version","manual_override") VALUES (2,'conversation_1','session_1','codex','2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference','{}',1,0);
INSERT INTO "conversations" ("rowid","id","session_id","harness","started_at","ended_at","summary","topics","decisions","created_at","updated_at","updated_by","vector_clock","version","manual_override") VALUES (3,'conversation_2','session_2','codex','2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference','{}',1,0);
INSERT INTO "memories" ("rowid","id","type","category","content","confidence","importance","source_id","source_type","tags","who","why","project","created_at","updated_at","updated_by","last_accessed","access_count","vector_clock","version","manual_override","pinned","content_hash","normalized_content","is_deleted","deleted_at","extraction_status","embedding_model","extraction_model","update_count","idempotency_key","runtime_path","source_path","source_section","scope","agent_id","visibility") VALUES (1,'memory_0','fact','parity','Seed 0: café, quote '' and newline
second line',0.75,0.25,'source_0','fixture',NULL,NULL,NULL,'project_0','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference',NULL,0,'{}',1,0,1,'hash_0','seed 0',0,NULL,'none',NULL,NULL,0,NULL,NULL,NULL,NULL,'global','default','global');
INSERT INTO "memories" ("rowid","id","type","category","content","confidence","importance","source_id","source_type","tags","who","why","project","created_at","updated_at","updated_by","last_accessed","access_count","vector_clock","version","manual_override","pinned","content_hash","normalized_content","is_deleted","deleted_at","extraction_status","embedding_model","extraction_model","update_count","idempotency_key","runtime_path","source_path","source_section","scope","agent_id","visibility") VALUES (2,'memory_1','fact','parity','Seed 1: café, quote '' and newline
second line',0.75,0.35,'source_1','fixture',NULL,NULL,NULL,'project_1','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference',NULL,0,'{}',1,0,0,'hash_1','seed 1',0,NULL,'none',NULL,NULL,0,NULL,NULL,NULL,NULL,'global','agent_alpha','private');
INSERT INTO "memories" ("rowid","id","type","category","content","confidence","importance","source_id","source_type","tags","who","why","project","created_at","updated_at","updated_by","last_accessed","access_count","vector_clock","version","manual_override","pinned","content_hash","normalized_content","is_deleted","deleted_at","extraction_status","embedding_model","extraction_model","update_count","idempotency_key","runtime_path","source_path","source_section","scope","agent_id","visibility") VALUES (3,'memory_2','fact','parity','Seed 2: café, quote '' and newline
second line',0.75,0.45,'source_2','fixture',NULL,NULL,NULL,'project_2','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference',NULL,0,'{}',1,0,0,'hash_2','seed 2',0,NULL,'none',NULL,NULL,0,NULL,NULL,NULL,NULL,'project','agent_beta','global');
INSERT INTO "embeddings" ("rowid","id","content_hash","vector","dimensions","source_type","source_id","chunk_text","created_at") VALUES (1,'embedding_0','embedding_hash_0',X'0000803f0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',768,'memory','memory_0','Seed 0','2026-01-02T03:04:05.000Z');
INSERT INTO "embeddings" ("rowid","id","content_hash","vector","dimensions","source_type","source_id","chunk_text","created_at") VALUES (2,'embedding_1','embedding_hash_1',X'000000000000803f00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',768,'memory','memory_1','Seed 1','2026-01-02T03:04:05.000Z');
INSERT INTO "embeddings" ("rowid","id","content_hash","vector","dimensions","source_type","source_id","chunk_text","created_at") VALUES (3,'embedding_2','embedding_hash_2',X'00000000000000000000803f000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',768,'memory','memory_2','Seed 2','2026-01-02T03:04:05.000Z');
INSERT INTO "vec_embeddings" ("rowid","embedding") VALUES (1,X'0000803f0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
INSERT INTO "vec_embeddings" ("rowid","embedding") VALUES (2,X'000000000000803f00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
INSERT INTO "vec_embeddings" ("rowid","embedding") VALUES (3,X'00000000000000000000803f000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
INSERT INTO "memories_fts" ("rowid","content") VALUES (1,'Seed 0: café, quote '' and newline
second line');
INSERT INTO "memories_fts" ("rowid","content") VALUES (2,'Seed 1: café, quote '' and newline
second line');
INSERT INTO "memories_fts" ("rowid","content") VALUES (3,'Seed 2: café, quote '' and newline
second line');
INSERT INTO "memories_fts_state" ("rowid","id","memory_count","indexed_count","updated_at") VALUES (1,1,-1,3,'2026-01-02T03:04:05.000Z');
INSERT INTO "entities" ("rowid","id","name","entity_type","description","created_at","updated_at","canonical_name","mentions","embedding","agent_id","pinned","pinned_at","last_synthesized_at","community_id") VALUES (1,'entity_0','Fixture Entity 0','concept',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','fixture entity 0',0,NULL,'default',0,NULL,NULL,NULL);
INSERT INTO "entities" ("rowid","id","name","entity_type","description","created_at","updated_at","canonical_name","mentions","embedding","agent_id","pinned","pinned_at","last_synthesized_at","community_id") VALUES (2,'entity_1','Fixture Entity 1','concept',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','fixture entity 1',0,NULL,'agent_alpha',0,NULL,NULL,NULL);
INSERT INTO "entities" ("rowid","id","name","entity_type","description","created_at","updated_at","canonical_name","mentions","embedding","agent_id","pinned","pinned_at","last_synthesized_at","community_id") VALUES (3,'entity_2','Fixture Entity 2','concept',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','fixture entity 2',0,NULL,'agent_beta',0,NULL,NULL,NULL);
INSERT INTO "relations" ("rowid","id","source_entity_id","target_entity_id","relation_type","strength","metadata","created_at","mentions","confidence","updated_at") VALUES (1,'relation_0','entity_0','entity_1','related_to',1,NULL,'2026-01-02T03:04:05.000Z',1,0.5,NULL);
INSERT INTO "memory_entity_mentions" ("rowid","memory_id","entity_id","mention_text","confidence","created_at") VALUES (1,'memory_0','entity_0',NULL,NULL,NULL);
INSERT INTO "documents" ("rowid","id","source_url","source_type","content_type","content_hash","title","raw_content","status","error","connector_id","chunk_count","memory_count","metadata_json","created_at","updated_at","completed_at") VALUES (1,'document_0','fixture:document:0','text',NULL,'document_hash_0','Document 0',NULL,'queued',NULL,NULL,0,0,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL);
INSERT INTO "documents" ("rowid","id","source_url","source_type","content_type","content_hash","title","raw_content","status","error","connector_id","chunk_count","memory_count","metadata_json","created_at","updated_at","completed_at") VALUES (2,'document_1','fixture:document:1','text',NULL,'document_hash_1','Document 1',NULL,'queued',NULL,NULL,0,0,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL);
INSERT INTO "documents" ("rowid","id","source_url","source_type","content_type","content_hash","title","raw_content","status","error","connector_id","chunk_count","memory_count","metadata_json","created_at","updated_at","completed_at") VALUES (3,'document_2','fixture:document:2','text',NULL,'document_hash_2','Document 2',NULL,'queued',NULL,NULL,0,0,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL);
INSERT INTO "entity_aspects" ("rowid","id","entity_id","agent_id","name","canonical_name","weight","created_at","updated_at") VALUES (1,'aspect_0','entity_0','default','Details','details',0.5,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z');
INSERT INTO "entity_aspects" ("rowid","id","entity_id","agent_id","name","canonical_name","weight","created_at","updated_at") VALUES (2,'aspect_1','entity_1','agent_alpha','Details','details',0.5,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z');
INSERT INTO "entity_aspects" ("rowid","id","entity_id","agent_id","name","canonical_name","weight","created_at","updated_at") VALUES (3,'aspect_2','entity_2','agent_beta','Details','details',0.5,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z');
INSERT INTO "entity_attributes" ("rowid","id","aspect_id","agent_id","memory_id","kind","content","normalized_content","confidence","importance","status","superseded_by","created_at","updated_at","claim_key","group_key") VALUES (1,'claim_0','aspect_0','default','memory_0','fact','Claim 0','claim 0',0.8,0.5,'active',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','claim_key_0','details');
INSERT INTO "entity_attributes" ("rowid","id","aspect_id","agent_id","memory_id","kind","content","normalized_content","confidence","importance","status","superseded_by","created_at","updated_at","claim_key","group_key") VALUES (2,'claim_1','aspect_1','agent_alpha','memory_1','fact','Claim 1','claim 1',0.8,0.5,'active',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','claim_key_1','details');
INSERT INTO "entity_attributes" ("rowid","id","aspect_id","agent_id","memory_id","kind","content","normalized_content","confidence","importance","status","superseded_by","created_at","updated_at","claim_key","group_key") VALUES (3,'claim_2','aspect_2','agent_beta','memory_2','fact','Claim 2','claim 2',0.8,0.5,'active',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','claim_key_2','details');
INSERT INTO "memory_jobs" ("rowid","id","memory_id","job_type","status","payload","result","attempts","max_attempts","leased_at","completed_at","failed_at","error","created_at","updated_at","document_id") VALUES (1,'job_0','memory_0','embed','pending',NULL,NULL,0,3,NULL,NULL,NULL,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL);
INSERT INTO "memory_jobs" ("rowid","id","memory_id","job_type","status","payload","result","attempts","max_attempts","leased_at","completed_at","failed_at","error","created_at","updated_at","document_id") VALUES (2,'job_1','memory_1','embed','failed',NULL,NULL,0,3,NULL,NULL,NULL,'fixture_failure','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL);
INSERT INTO "memory_jobs" ("rowid","id","memory_id","job_type","status","payload","result","attempts","max_attempts","leased_at","completed_at","failed_at","error","created_at","updated_at","document_id") VALUES (3,'job_2','memory_2','extract','pending',NULL,NULL,0,3,NULL,NULL,NULL,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL);
INSERT INTO "entities_fts" ("rowid","name","canonical_name") VALUES (1,'Fixture Entity 0','fixture entity 0');
INSERT INTO "entities_fts" ("rowid","name","canonical_name") VALUES (2,'Fixture Entity 1','fixture entity 1');
INSERT INTO "entities_fts" ("rowid","name","canonical_name") VALUES (3,'Fixture Entity 2','fixture entity 2');
INSERT INTO "agents" ("rowid","id","name","read_policy","policy_group","created_at","updated_at") VALUES (1,'default','default','shared',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z');
INSERT INTO "agents" ("rowid","id","name","read_policy","policy_group","created_at","updated_at") VALUES (2,'agent_alpha','agent_alpha','isolated',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z');
INSERT INTO "agents" ("rowid","id","name","read_policy","policy_group","created_at","updated_at") VALUES (3,'agent_beta','agent_beta','isolated',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z');
INSERT INTO "session_transcripts" ("rowid","session_key","content","harness","project","agent_id","created_at","updated_at") VALUES (1,'session_0','User: evidence 0
Assistant: retained','codex','project_0','default','2026-01-02T03:04:05.000Z',NULL);
INSERT INTO "session_transcripts" ("rowid","session_key","content","harness","project","agent_id","created_at","updated_at") VALUES (2,'session_1','User: evidence 1
Assistant: retained','codex','project_1','agent_alpha','2026-01-02T03:04:05.000Z',NULL);
INSERT INTO "session_transcripts" ("rowid","session_key","content","harness","project","agent_id","created_at","updated_at") VALUES (3,'session_2','User: evidence 2
Assistant: retained','codex','project_2','agent_beta','2026-01-02T03:04:05.000Z',NULL);
INSERT INTO "session_transcripts_fts" ("rowid","content") VALUES (1,'User: evidence 0
Assistant: retained');
INSERT INTO "session_transcripts_fts" ("rowid","content") VALUES (2,'User: evidence 1
Assistant: retained');
INSERT INTO "session_transcripts_fts" ("rowid","content") VALUES (3,'User: evidence 2
Assistant: retained');
INSERT INTO "memory_artifacts" ("rowid","agent_id","source_path","source_sha256","source_kind","session_id","session_key","session_token","project","harness","captured_at","started_at","ended_at","manifest_path","source_node_id","memory_sentence","memory_sentence_quality","content","updated_at") VALUES (1,'default','/fixture/source_0/note.md','0000000000000000000000000000000000000000000000000000000000000000','source','session_0',NULL,'token_0',NULL,NULL,'2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,NULL,NULL,'Source evidence 0','2026-01-02T03:04:05.000Z');
INSERT INTO "memory_artifacts" ("rowid","agent_id","source_path","source_sha256","source_kind","session_id","session_key","session_token","project","harness","captured_at","started_at","ended_at","manifest_path","source_node_id","memory_sentence","memory_sentence_quality","content","updated_at") VALUES (2,'agent_alpha','/fixture/source_1/note.md','1111111111111111111111111111111111111111111111111111111111111111','source','session_1',NULL,'token_1',NULL,NULL,'2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,NULL,NULL,'Source evidence 1','2026-01-02T03:04:05.000Z');
INSERT INTO "memory_artifacts" ("rowid","agent_id","source_path","source_sha256","source_kind","session_id","session_key","session_token","project","harness","captured_at","started_at","ended_at","manifest_path","source_node_id","memory_sentence","memory_sentence_quality","content","updated_at") VALUES (3,'agent_beta','/fixture/source_2/note.md','2222222222222222222222222222222222222222222222222222222222222222','source','session_2',NULL,'token_2',NULL,NULL,'2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,NULL,NULL,'Source evidence 2','2026-01-02T03:04:05.000Z');
INSERT INTO "memory_artifacts_fts" ("rowid","content","source_path") VALUES (1,'Source evidence 0','/fixture/source_0/note.md');
INSERT INTO "memory_artifacts_fts" ("rowid","content","source_path") VALUES (2,'Source evidence 1','/fixture/source_1/note.md');
INSERT INTO "memory_artifacts_fts" ("rowid","content","source_path") VALUES (3,'Source evidence 2','/fixture/source_2/note.md');
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence VALUES ('schema_migrations_audit',60);
INSERT INTO sqlite_sequence VALUES ('vec_embeddings_chunks',1);
INSERT INTO sqlite_sequence VALUES ('vec_embeddings_rowids',3);
CREATE INDEX idx_conversations_session
			ON conversations(session_id);
CREATE INDEX idx_conversations_harness
			ON conversations(harness);
CREATE INDEX idx_memories_type
			ON memories(type);
CREATE INDEX idx_memories_category
			ON memories(category);
CREATE INDEX idx_memories_pinned
			ON memories(pinned);
CREATE INDEX idx_memories_importance
			ON memories(importance DESC);
CREATE INDEX idx_memories_created
			ON memories(created_at DESC);
CREATE INDEX idx_embeddings_source
			ON embeddings(source_type, source_id);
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
CREATE INDEX idx_memories_is_deleted
			ON memories(is_deleted);
CREATE INDEX idx_memories_extraction_status
			ON memories(extraction_status);
CREATE INDEX idx_memory_history_memory_id
			ON memory_history(memory_id);
CREATE INDEX idx_relations_source
			ON relations(source_entity_id);
CREATE INDEX idx_relations_target
			ON relations(target_entity_id);
CREATE INDEX idx_memory_entity_mentions_entity
			ON memory_entity_mentions(entity_id);
CREATE INDEX idx_memories_deleted_at
			ON memories(deleted_at)
			WHERE is_deleted = 1;
CREATE INDEX idx_memory_history_created_at
			ON memory_history(created_at);
CREATE INDEX idx_entities_canonical_name ON entities(canonical_name);
CREATE INDEX idx_relations_composite ON relations(source_entity_id, relation_type);
CREATE UNIQUE INDEX idx_memories_idempotency_key
		 ON memories(idempotency_key)
		 WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_documents_status
		 ON documents(status);
CREATE INDEX idx_documents_source_url
		 ON documents(source_url);
CREATE INDEX idx_documents_connector_id
		 ON documents(connector_id);
CREATE INDEX idx_documents_content_hash
		 ON documents(content_hash);
CREATE INDEX idx_connectors_provider
		 ON connectors(provider);
CREATE UNIQUE INDEX idx_embeddings_content_hash_unique
			ON embeddings(content_hash)
	;
CREATE INDEX idx_summary_jobs_status
		 ON summary_jobs(status);
CREATE INDEX idx_session_scores_project
			ON session_scores(project, created_at);
CREATE INDEX idx_session_scores_session
			ON session_scores(session_key);
CREATE INDEX idx_scheduled_tasks_enabled_next
			ON scheduled_tasks(enabled, next_run_at);
CREATE INDEX idx_task_runs_task_id
			ON task_runs(task_id);
CREATE INDEX idx_task_runs_status
			ON task_runs(status);
CREATE INDEX idx_ingestion_jobs_status
			ON ingestion_jobs(status);
CREATE INDEX idx_ingestion_jobs_file_hash
			ON ingestion_jobs(file_hash);
CREATE INDEX idx_ingestion_jobs_source_path
			ON ingestion_jobs(source_path);
CREATE INDEX idx_telemetry_events_event
			ON telemetry_events(event);
CREATE INDEX idx_telemetry_events_timestamp
			ON telemetry_events(timestamp);
CREATE INDEX idx_telemetry_events_unsent
			ON telemetry_events(sent_to_posthog) WHERE sent_to_posthog = 0;
CREATE INDEX idx_checkpoints_session
			ON session_checkpoints(session_key, created_at DESC);
CREATE INDEX idx_checkpoints_project
			ON session_checkpoints(project_normalized, created_at DESC);
CREATE INDEX idx_skill_meta_agent ON skill_meta(agent_id);
CREATE INDEX idx_skill_meta_source ON skill_meta(source);
CREATE INDEX idx_entities_agent ON entities(agent_id);
CREATE INDEX idx_entity_aspects_entity ON entity_aspects(entity_id);
CREATE INDEX idx_entity_aspects_agent ON entity_aspects(agent_id);
CREATE INDEX idx_entity_aspects_weight ON entity_aspects(weight DESC);
CREATE INDEX idx_entity_attributes_aspect ON entity_attributes(aspect_id);
CREATE INDEX idx_entity_attributes_agent ON entity_attributes(agent_id);
CREATE INDEX idx_entity_attributes_kind ON entity_attributes(kind);
CREATE INDEX idx_entity_attributes_status ON entity_attributes(status);
CREATE INDEX idx_entity_dependencies_source ON entity_dependencies(source_entity_id);
CREATE INDEX idx_entity_dependencies_target ON entity_dependencies(target_entity_id);
CREATE INDEX idx_entity_dependencies_agent ON entity_dependencies(agent_id);
CREATE INDEX idx_task_meta_agent ON task_meta(agent_id);
CREATE INDEX idx_task_meta_status ON task_meta(status);
CREATE INDEX idx_task_meta_retention ON task_meta(retention_until);
CREATE INDEX idx_entities_pinned ON entities(agent_id, pinned, pinned_at DESC);
CREATE INDEX idx_cold_memory_id ON memories_cold(memory_id);
CREATE INDEX idx_cold_agent ON memories_cold(agent_id);
CREATE INDEX idx_cold_project ON memories_cold(project);
CREATE INDEX idx_cold_archived_at ON memories_cold(archived_at);
CREATE INDEX idx_cold_source ON memories_cold(cold_source_id);
CREATE INDEX idx_summaries_project_depth ON session_summaries(project, depth);
CREATE INDEX idx_summaries_kind ON session_summaries(kind);
CREATE INDEX idx_summaries_agent ON session_summaries(agent_id);
CREATE INDEX idx_summaries_latest ON session_summaries(latest_at DESC);
CREATE INDEX idx_summary_children_child ON session_summary_children(child_id);
CREATE INDEX idx_summaries_session_key ON session_summaries(session_key);
CREATE INDEX idx_memory_jobs_status
			ON memory_jobs(status);
CREATE INDEX idx_memory_jobs_memory_id
			ON memory_jobs(memory_id);
CREATE INDEX idx_memory_jobs_completed_at
			ON memory_jobs(completed_at);
CREATE INDEX idx_memory_jobs_failed_at
			ON memory_jobs(failed_at);
CREATE INDEX idx_memories_scope ON memories(scope) WHERE scope IS NOT NULL;
CREATE TRIGGER entities_fts_ai AFTER INSERT ON entities BEGIN
			INSERT INTO entities_fts(rowid, name, canonical_name)
			VALUES (new.rowid, new.name, new.canonical_name);
		END;
CREATE TRIGGER entities_fts_ad AFTER DELETE ON entities BEGIN
			INSERT INTO entities_fts(entities_fts, rowid, name, canonical_name)
			VALUES ('delete', old.rowid, old.name, old.canonical_name);
		END;
CREATE TRIGGER entities_fts_au AFTER UPDATE ON entities BEGIN
			INSERT INTO entities_fts(entities_fts, rowid, name, canonical_name)
			VALUES ('delete', old.rowid, old.name, old.canonical_name);
			INSERT INTO entities_fts(rowid, name, canonical_name)
			VALUES (new.rowid, new.name, new.canonical_name);
		END;
CREATE INDEX idx_entity_communities_agent ON entity_communities(agent_id);
CREATE INDEX idx_hints_memory ON memory_hints(memory_id);
CREATE INDEX idx_hints_agent ON memory_hints(agent_id);
CREATE TRIGGER memory_hints_fts_ai AFTER INSERT ON memory_hints BEGIN
			INSERT INTO memory_hints_fts(rowid, hint)
			VALUES (new.rowid, new.hint);
		END;
CREATE TRIGGER memory_hints_fts_ad AFTER DELETE ON memory_hints BEGIN
			INSERT INTO memory_hints_fts(memory_hints_fts, rowid, hint)
			VALUES ('delete', old.rowid, old.hint);
		END;
CREATE TRIGGER memory_hints_fts_au AFTER UPDATE ON memory_hints BEGIN
			INSERT INTO memory_hints_fts(memory_hints_fts, rowid, hint)
			VALUES ('delete', old.rowid, old.hint);
			INSERT INTO memory_hints_fts(rowid, hint)
			VALUES (new.rowid, new.hint);
		END;
CREATE UNIQUE INDEX idx_entity_deps_unique
		ON entity_dependencies(
			source_entity_id, target_entity_id,
			dependency_type, agent_id
		)
	;
CREATE INDEX idx_path_feedback_events_agent_path
			ON path_feedback_events(agent_id, path_hash);
CREATE INDEX idx_path_feedback_events_session
			ON path_feedback_events(session_key);
CREATE INDEX idx_path_feedback_events_memory
			ON path_feedback_events(memory_id);
CREATE INDEX idx_session_memories_session
			ON session_memories(session_key);
CREATE INDEX idx_session_memories_memory
			ON session_memories(memory_id);
CREATE INDEX idx_session_memories_agent_session
			ON session_memories(agent_id, session_key);
CREATE INDEX idx_memories_agent_id
			ON memories(agent_id);
CREATE INDEX idx_memories_agent_visibility
			ON memories(agent_id, visibility);
CREATE INDEX idx_summaries_source_type
			ON session_summaries(source_type);
CREATE INDEX idx_summaries_source_ref
			ON session_summaries(source_ref);
CREATE INDEX idx_summary_jobs_agent
			ON summary_jobs(agent_id, created_at);
CREATE INDEX idx_session_scores_agent_session
			ON session_scores(agent_id, session_key, created_at);
CREATE INDEX idx_memory_md_heads_lease
			ON memory_md_heads(lease_expires_at);
CREATE INDEX idx_st_project
			ON session_transcripts(project);
CREATE INDEX idx_st_created
			ON session_transcripts(created_at);
CREATE INDEX idx_st_agent_updated
			ON session_transcripts(agent_id, updated_at);
CREATE TRIGGER session_transcripts_fts_ai AFTER INSERT ON session_transcripts BEGIN
			INSERT INTO session_transcripts_fts(rowid, content)
			VALUES (new.rowid, new.content);
		END;
CREATE TRIGGER session_transcripts_fts_ad AFTER DELETE ON session_transcripts BEGIN
			INSERT INTO session_transcripts_fts(session_transcripts_fts, rowid, content)
			VALUES ('delete', old.rowid, old.content);
		END;
CREATE TRIGGER session_transcripts_fts_au AFTER UPDATE ON session_transcripts BEGIN
			INSERT INTO session_transcripts_fts(session_transcripts_fts, rowid, content)
			VALUES ('delete', old.rowid, old.content);
			INSERT INTO session_transcripts_fts(rowid, content)
			VALUES (new.rowid, new.content);
		END;
CREATE INDEX idx_summaries_agent_session_key
			ON session_summaries(agent_id, session_key);
CREATE UNIQUE INDEX idx_summaries_agent_session_depth_summary
			ON session_summaries(agent_id, session_key, depth)
			WHERE session_key IS NOT NULL
			  AND COALESCE(source_type, 'summary') = 'summary';
CREATE INDEX idx_thread_heads_agent_latest
			ON memory_thread_heads(agent_id, latest_at DESC);
CREATE INDEX idx_thread_heads_agent_project
			ON memory_thread_heads(agent_id, project);
CREATE INDEX idx_entity_dependency_history_dep
			ON entity_dependency_history(dependency_id);
CREATE INDEX idx_entity_dependency_history_agent
			ON entity_dependency_history(agent_id);
CREATE INDEX idx_entity_dependency_history_created
			ON entity_dependency_history(created_at DESC);
CREATE TRIGGER trg_entity_dependencies_related_to_reason_insert
		BEFORE INSERT ON entity_dependencies
		FOR EACH ROW
		WHEN NEW.dependency_type = 'related_to'
		  AND (NEW.reason IS NULL OR length(trim(NEW.reason)) = 0)
		BEGIN
			SELECT RAISE(ABORT, 'related_to dependencies require a non-empty reason');
		END;
CREATE TRIGGER trg_entity_dependencies_related_to_reason_update
		BEFORE UPDATE OF dependency_type, reason ON entity_dependencies
		FOR EACH ROW
		WHEN NEW.dependency_type = 'related_to'
		  AND (NEW.reason IS NULL OR length(trim(NEW.reason)) = 0)
		BEGIN
			SELECT RAISE(ABORT, 'related_to dependencies require a non-empty reason');
		END;
CREATE TRIGGER trg_entity_dependencies_audit_insert
		AFTER INSERT ON entity_dependencies
		FOR EACH ROW
		BEGIN
			INSERT INTO entity_dependency_history (
				id, dependency_id, source_entity_id, target_entity_id, agent_id,
				dependency_type, event, changed_by, reason, previous_reason,
				metadata, created_at
			) VALUES (
				lower(hex(randomblob(16))),
				NEW.id,
				NEW.source_entity_id,
				NEW.target_entity_id,
				NEW.agent_id,
				NEW.dependency_type,
				'created',
				'db-trigger',
				COALESCE(NEW.reason, 'created without reason'),
				NULL,
				'{"source":"trg_entity_dependencies_audit_insert"}',
				datetime('now')
			);
		END;
CREATE TRIGGER trg_entity_dependencies_audit_update
		AFTER UPDATE ON entity_dependencies
		FOR EACH ROW
		BEGIN
			INSERT INTO entity_dependency_history (
				id, dependency_id, source_entity_id, target_entity_id, agent_id,
				dependency_type, event, changed_by, reason, previous_reason,
				metadata, created_at
			) VALUES (
				lower(hex(randomblob(16))),
				NEW.id,
				NEW.source_entity_id,
				NEW.target_entity_id,
				NEW.agent_id,
				NEW.dependency_type,
				'updated',
				'db-trigger',
				COALESCE(NEW.reason, 'updated without reason'),
				OLD.reason,
				'{"source":"trg_entity_dependencies_audit_update"}',
				datetime('now')
			);
		END;
CREATE TRIGGER trg_entity_dependencies_audit_delete
		AFTER DELETE ON entity_dependencies
		FOR EACH ROW
		BEGIN
			INSERT INTO entity_dependency_history (
				id, dependency_id, source_entity_id, target_entity_id, agent_id,
				dependency_type, event, changed_by, reason, previous_reason,
				metadata, created_at
			) VALUES (
				lower(hex(randomblob(16))),
				OLD.id,
				OLD.source_entity_id,
				OLD.target_entity_id,
				OLD.agent_id,
				OLD.dependency_type,
				'deleted',
				'db-trigger',
				COALESCE(OLD.reason, 'deleted without reason'),
				NULL,
				'{"source":"trg_entity_dependencies_audit_delete"}',
				datetime('now')
			);
		END;
CREATE INDEX idx_summary_jobs_agent_trigger
			ON summary_jobs(agent_id, trigger, created_at);
CREATE INDEX idx_summary_jobs_agent_session
			ON summary_jobs(agent_id, session_key, created_at);
CREATE INDEX idx_memory_artifacts_agent_kind
			ON memory_artifacts(agent_id, source_kind, captured_at DESC);
CREATE INDEX idx_memory_artifacts_agent_session
			ON memory_artifacts(agent_id, session_token, captured_at DESC);
CREATE INDEX idx_memory_artifacts_agent_membership
			ON memory_artifacts(agent_id, COALESCE(ended_at, captured_at) DESC);
CREATE TRIGGER memory_artifacts_fts_ai AFTER INSERT ON memory_artifacts BEGIN
			INSERT INTO memory_artifacts_fts(rowid, content, source_path)
			VALUES (new.rowid, new.content, new.source_path);
		END;
CREATE TRIGGER memory_artifacts_fts_ad AFTER DELETE ON memory_artifacts BEGIN
			INSERT INTO memory_artifacts_fts(memory_artifacts_fts, rowid, content, source_path)
			VALUES ('delete', old.rowid, old.content, old.source_path);
		END;
CREATE TRIGGER memory_artifacts_fts_au AFTER UPDATE ON memory_artifacts BEGIN
			INSERT INTO memory_artifacts_fts(memory_artifacts_fts, rowid, content, source_path)
			VALUES ('delete', old.rowid, old.content, old.source_path);
			INSERT INTO memory_artifacts_fts(rowid, content, source_path)
			VALUES (new.rowid, new.content, new.source_path);
		END;
CREATE INDEX idx_skill_inv_name ON skill_invocations(skill_name, created_at);
CREATE INDEX idx_skill_inv_agent ON skill_invocations(agent_id, created_at);
CREATE INDEX idx_task_scope_hints_agent
			ON task_scope_hints(agent_id, updated_at);
CREATE INDEX idx_dreaming_passes_agent
		ON dreaming_passes (agent_id, created_at DESC);
CREATE UNIQUE INDEX idx_memories_content_hash_unique
		ON memories(
			content_hash,
			COALESCE(NULLIF(agent_id, ''), 'default'),
			COALESCE(scope, '__NULL__')
		)
		WHERE content_hash IS NOT NULL AND is_deleted = 0
	;
CREATE INDEX idx_entities_order
			ON entities(agent_id, pinned DESC, pinned_at DESC, mentions DESC, updated_at DESC, name);
CREATE INDEX idx_entities_extracted_mentions
			ON entities(entity_type, mentions)
			WHERE entity_type = 'extracted';
CREATE INDEX idx_entity_attributes_claim_key
			ON entity_attributes(agent_id, aspect_id, claim_key, status)
			WHERE claim_key IS NOT NULL;
CREATE INDEX idx_entity_attributes_group_key
			ON entity_attributes(agent_id, aspect_id, group_key, status)
			WHERE group_key IS NOT NULL;
CREATE INDEX idx_entity_attributes_group_claim
			ON entity_attributes(agent_id, aspect_id, group_key, claim_key, status)
			WHERE claim_key IS NOT NULL;
PRAGMA user_version=0;
COMMIT;
PRAGMA foreign_keys=OFF;
