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
		, content_hash TEXT, normalized_content TEXT, is_deleted INTEGER DEFAULT 0, deleted_at TEXT, extraction_status TEXT DEFAULT 'none', embedding_model TEXT, extraction_model TEXT, update_count INTEGER DEFAULT 0, idempotency_key TEXT, runtime_path TEXT, source_path TEXT, source_section TEXT, scope TEXT DEFAULT NULL, agent_id TEXT DEFAULT 'default', visibility TEXT DEFAULT 'global', superseded_by TEXT, superseded_at TEXT, superseded_reason TEXT, memory_kind TEXT, evidence_meta TEXT, stale_at TEXT, review_after TEXT, author_user_id TEXT, compartment_id INTEGER REFERENCES compartments(id));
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
			created_at TEXT NOT NULL, actor_type TEXT, session_id TEXT, request_id TEXT, compartment_id INTEGER REFERENCES compartments(id), agent_id TEXT, dreaming_pass_id TEXT,
			FOREIGN KEY (memory_id) REFERENCES memories(id)
		);
CREATE TABLE relations (
			id TEXT PRIMARY KEY,
			source_entity_id TEXT NOT NULL,
			target_entity_id TEXT NOT NULL,
			relation_type TEXT NOT NULL,
			strength REAL DEFAULT 1.0,
			metadata TEXT,
			created_at TEXT NOT NULL, mentions INTEGER DEFAULT 1, confidence REAL DEFAULT 0.5, updated_at TEXT, compartment_id INTEGER REFERENCES compartments(id), agent_id TEXT, dreaming_pass_id TEXT,
			FOREIGN KEY (source_entity_id) REFERENCES entities(id),
			FOREIGN KEY (target_entity_id) REFERENCES entities(id)
		);
CREATE TABLE memory_entity_mentions (
			memory_id TEXT NOT NULL,
			entity_id TEXT NOT NULL, mention_text TEXT, confidence REAL, created_at TEXT, compartment_id INTEGER REFERENCES compartments(id), agent_id TEXT, dreaming_pass_id TEXT,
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
		, agent_id TEXT NOT NULL DEFAULT 'default', project TEXT, author_user_id TEXT, compartment_id INTEGER REFERENCES compartments(id));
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
		, agent_id TEXT NOT NULL DEFAULT 'default', session_id TEXT, trigger TEXT NOT NULL DEFAULT 'session_end', captured_at TEXT, started_at TEXT, ended_at TEXT, content_hash TEXT, boundary_reason TEXT);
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
CREATE TABLE telemetry_events (
			id TEXT PRIMARY KEY,
			event TEXT NOT NULL,
			timestamp TEXT NOT NULL,
			properties TEXT NOT NULL,
			sent_to_posthog INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL
		, source TEXT NOT NULL DEFAULT 'daemon', claim_token TEXT, claimed_at TEXT, delivery_attempts INTEGER NOT NULL DEFAULT 0, last_attempt_at TEXT, sent_at TEXT, last_failure_code TEXT);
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
		, focal_entity_ids TEXT, focal_entity_names TEXT, active_aspect_ids TEXT, surfaced_constraint_count INTEGER, traversal_memory_count INTEGER, agent_id TEXT, compartment_id INTEGER REFERENCES compartments(id), author_user_id TEXT);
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
		, claim_key TEXT, group_key TEXT, source_id TEXT, source_kind TEXT, source_path TEXT, source_root TEXT, proposal_id TEXT, proposal_evidence TEXT NOT NULL DEFAULT '[]', version INTEGER NOT NULL DEFAULT 1, version_root_id TEXT, previous_attribute_id TEXT, archived_at TEXT, archived_by TEXT, archive_reason TEXT, occurred_start TEXT, occurred_end TEXT, valid_from TEXT, valid_until TEXT, time_precision TEXT, compartment_id INTEGER REFERENCES compartments(id));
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
		, reason TEXT, confidence REAL DEFAULT 0.7, source_id TEXT, source_kind TEXT, source_path TEXT, source_root TEXT, proposal_id TEXT, proposal_evidence TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', archived_at TEXT, archived_by TEXT, archive_reason TEXT, compartment_id INTEGER REFERENCES compartments(id));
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
		, compartment_id INTEGER REFERENCES compartments(id), author_user_id TEXT, provenance_resolved INTEGER NOT NULL DEFAULT 0);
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
		, source_type TEXT, source_ref TEXT, meta_json TEXT, author_user_id TEXT, compartment_id INTEGER REFERENCES compartments(id));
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
			document_id TEXT, lease_token TEXT,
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
		, source_id TEXT, source_kind TEXT, source_path TEXT, source_root TEXT, compartment_id INTEGER REFERENCES compartments(id));
CREATE TABLE memory_hints (
			id TEXT PRIMARY KEY,
			memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
			agent_id TEXT NOT NULL,
			hint TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now')), compartment_id INTEGER REFERENCES compartments(id),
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
		, kind TEXT NOT NULL DEFAULT 'legacy' CHECK (kind IN ('legacy','personal','team','organization')), owner_user_id TEXT, owner_group_id TEXT, archived_at TEXT);
CREATE TABLE memory_md_heads (
			agent_id TEXT PRIMARY KEY,
			content TEXT NOT NULL DEFAULT '',
			content_hash TEXT NOT NULL DEFAULT '',
			revision INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL,
			lease_token TEXT,
			lease_owner TEXT,
			lease_expires_at TEXT
		, revision_id TEXT, pass_id TEXT, format_version INTEGER NOT NULL DEFAULT 1, is_current INTEGER NOT NULL DEFAULT 0);
CREATE TABLE "session_transcripts" (
			session_key TEXT NOT NULL,
			content TEXT NOT NULL,
			harness TEXT,
			project TEXT,
			agent_id TEXT NOT NULL DEFAULT 'default',
			created_at TEXT NOT NULL,
			updated_at TEXT, completed_at TEXT, content_hash TEXT, source_id TEXT, source_record_id TEXT, source_meta_json TEXT, speaker_user_id TEXT, compartment_id INTEGER REFERENCES compartments(id),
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
			updated_at TEXT NOT NULL, source_mtime_ms REAL, is_deleted INTEGER NOT NULL DEFAULT 0, deleted_at TEXT, source_id TEXT, source_root TEXT, source_external_id TEXT, source_parent_path TEXT, source_meta_json TEXT, author_user_id TEXT, compartment_id INTEGER REFERENCES compartments(id),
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
		, harness TEXT, session_id TEXT, tool_use_id TEXT, cwd TEXT, origin TEXT, args TEXT);
CREATE TABLE task_scope_hints (
			task_id     TEXT PRIMARY KEY REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
			agent_id    TEXT NOT NULL DEFAULT 'default',
			created_at  TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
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
		, evidence_window_json TEXT, runbook_json TEXT, tokens_input INTEGER, tokens_output INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, tokens_cost REAL, head_revision INTEGER, head_hash TEXT, head_added INTEGER NOT NULL DEFAULT 0, head_updated INTEGER NOT NULL DEFAULT 0, head_removed INTEGER NOT NULL DEFAULT 0, head_deferred INTEGER NOT NULL DEFAULT 0, head_no_op INTEGER NOT NULL DEFAULT 0, head_base_revision INTEGER, scope_key TEXT, tokens_peak_context INTEGER, policy_hash TEXT, policy_source TEXT CHECK (policy_source IN ('default', 'custom')), compartment_id INTEGER REFERENCES compartments(id));
CREATE TABLE memory_search_telemetry (
			id TEXT PRIMARY KEY,
			created_at TEXT NOT NULL,
			route TEXT NOT NULL,
			agent_id TEXT NOT NULL,
			session_key TEXT,
			project TEXT,
			query TEXT NOT NULL,
			keyword_query TEXT,
			filters_json TEXT NOT NULL,
			method TEXT NOT NULL,
			result_count INTEGER NOT NULL,
			top_score REAL,
			no_hits INTEGER NOT NULL DEFAULT 0,
			duration_ms REAL NOT NULL DEFAULT 0,
			timings_json TEXT NOT NULL,
			results_json TEXT NOT NULL,
			sources_json TEXT
		, compartment_id INTEGER REFERENCES compartments(id));
CREATE TABLE ontology_proposals (
			id          TEXT PRIMARY KEY,
			agent_id    TEXT NOT NULL DEFAULT 'default',
			operation   TEXT NOT NULL,
			status      TEXT NOT NULL DEFAULT 'pending'
				CHECK (status IN ('pending', 'applied', 'rejected', 'failed')),
			payload     TEXT NOT NULL,
			confidence  REAL NOT NULL DEFAULT 0.0
				CHECK (confidence >= 0.0 AND confidence <= 1.0),
			rationale   TEXT NOT NULL DEFAULT '',
			evidence    TEXT NOT NULL DEFAULT '[]',
			risk        TEXT,
			source_kind TEXT,
			source_id   TEXT,
			source_path TEXT,
			source_root TEXT,
			created_by  TEXT NOT NULL DEFAULT 'ontology-proposal',
			applied_by  TEXT,
			rejected_by TEXT,
			result      TEXT,
			created_at  TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
			applied_at  TEXT,
			rejected_at TEXT
		, author_user_id TEXT, compartment_id INTEGER REFERENCES compartments(id), dreaming_pass_id TEXT);
CREATE TABLE daily_reflections (
			id               TEXT PRIMARY KEY,
			agent_id         TEXT NOT NULL DEFAULT 'default',
			date             TEXT NOT NULL,
			summary          TEXT NOT NULL DEFAULT '',
			patterns         TEXT NOT NULL DEFAULT '[]',
			question         TEXT,
			answer           TEXT,
			answer_memory_id TEXT,
			content_key      TEXT,
			memory_ids       TEXT NOT NULL DEFAULT '[]',
			summary_ids      TEXT NOT NULL DEFAULT '[]',
			model            TEXT,
			created_at       TEXT NOT NULL DEFAULT (datetime('now')),
			answered_at      TEXT
		, compartment_id INTEGER REFERENCES compartments(id));
CREATE TABLE epistemic_assertions (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL DEFAULT 'default',
			subject_entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
			claim_attribute_id TEXT REFERENCES entity_attributes(id) ON DELETE SET NULL,
			predicate TEXT NOT NULL CHECK (
				predicate IN ('claims', 'believes', 'observed', 'decided', 'prefers', 'denies', 'questions')
			),
			content TEXT NOT NULL,
			normalized_content TEXT NOT NULL,
			speaker TEXT,
			asserted_at TEXT NOT NULL,
			confidence REAL NOT NULL DEFAULT 0.0 CHECK (confidence >= 0.0 AND confidence <= 1.0),
			evidence TEXT NOT NULL DEFAULT '[]',
			source_kind TEXT,
			source_id TEXT,
			source_path TEXT,
			source_root TEXT,
			status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'superseded')),
			supersedes_assertion_id TEXT REFERENCES epistemic_assertions(id) ON DELETE SET NULL,
			archived_at TEXT,
			archived_by TEXT,
			archive_reason TEXT,
			created_by TEXT NOT NULL DEFAULT 'operator',
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		, compartment_id INTEGER REFERENCES compartments(id));
CREATE TABLE session_context_epochs (
			session_key TEXT NOT NULL,
			agent_id TEXT NOT NULL DEFAULT 'default',
			context_epoch INTEGER NOT NULL DEFAULT 0,
			reason TEXT NOT NULL,
			source_ref TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			PRIMARY KEY (session_key, agent_id, context_epoch)
		);
CREATE TABLE session_recall_events (
			session_key TEXT NOT NULL,
			agent_id TEXT NOT NULL DEFAULT 'default',
			context_epoch INTEGER NOT NULL DEFAULT 0,
			item_kind TEXT NOT NULL,
			item_id TEXT NOT NULL,
			surface TEXT NOT NULL,
			mode TEXT NOT NULL,
			score REAL,
			source TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')), compartment_id INTEGER REFERENCES compartments(id),
			PRIMARY KEY (session_key, agent_id, context_epoch, item_kind, item_id)
		);
CREATE TABLE aggregate_memory_sources (
			aggregate_memory_id TEXT NOT NULL,
			source_memory_id TEXT NOT NULL,
			agent_id TEXT NOT NULL DEFAULT 'default',
			created_at TEXT NOT NULL,
			PRIMARY KEY (aggregate_memory_id, source_memory_id)
		);
CREATE TABLE temporal_edges (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL DEFAULT 'default',
			subject_type TEXT NOT NULL,
			subject_id TEXT NOT NULL,
			facet TEXT NOT NULL CHECK(facet IN ('captured', 'session', 'source', 'observed', 'occurred', 'valid')),
			start_at TEXT NOT NULL,
			end_at TEXT,
			confidence REAL NOT NULL DEFAULT 1.0,
			provenance_json TEXT,
			metadata_json TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		, compartment_id INTEGER REFERENCES compartments(id));
CREATE TABLE entity_aliases (
			id TEXT PRIMARY KEY,
			entity_id TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
			agent_id TEXT NOT NULL DEFAULT 'default',
			alias TEXT NOT NULL,
			canonical_alias TEXT NOT NULL,
			confidence REAL NOT NULL DEFAULT 1.0,
			source TEXT,
			status TEXT NOT NULL DEFAULT 'active',
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		, compartment_id INTEGER REFERENCES compartments(id), dreaming_pass_id TEXT);
CREATE TABLE api_keys (
			id TEXT PRIMARY KEY,
			prefix TEXT NOT NULL UNIQUE,
			name TEXT NOT NULL,
			key_hash TEXT NOT NULL,
			role TEXT NOT NULL DEFAULT 'agent',
			scope_json TEXT NOT NULL DEFAULT '{}',
			permissions_json TEXT NOT NULL DEFAULT '[]',
			connector TEXT,
			harness TEXT,
			agent_id TEXT,
			allowed_projects_json TEXT,
			created_at TEXT NOT NULL,
			last_used_at TEXT,
			revoked_at TEXT,
			expires_at TEXT
		, user_id TEXT, device_id TEXT, session_id TEXT, kind TEXT NOT NULL DEFAULT 'legacy' CHECK (kind IN ('legacy','connector','personal','shared')), legacy INTEGER NOT NULL DEFAULT 0, parent_key_id TEXT REFERENCES api_keys(id));
CREATE TABLE transcript_capture_jobs (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL DEFAULT 'default',
			harness TEXT NOT NULL,
			session_key TEXT,
			session_id TEXT NOT NULL,
			project TEXT,
			transcript TEXT NOT NULL,
			raw_transcript TEXT,
			transcript_path TEXT,
			captured_at TEXT NOT NULL,
			ended_at TEXT,
			summary_status TEXT NOT NULL DEFAULT 'not_requested',
			status TEXT NOT NULL DEFAULT 'pending',
			attempts INTEGER NOT NULL DEFAULT 0,
			max_attempts INTEGER NOT NULL DEFAULT 5,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			completed_at TEXT,
			error TEXT
		, source_identity TEXT, source_sha256 TEXT, source_size_bytes INTEGER, source_mtime_ms REAL, source_format TEXT, audit_path TEXT);
CREATE TABLE aggregate_evidence_sources (
			aggregate_memory_id TEXT NOT NULL,
			source_kind TEXT NOT NULL,
			source_id TEXT NOT NULL,
			source_path TEXT,
			agent_id TEXT NOT NULL DEFAULT 'default',
			created_at TEXT NOT NULL,
			PRIMARY KEY (aggregate_memory_id, source_kind, source_id)
		);
CREATE TABLE legacy_markdown_imports (
			path TEXT PRIMARY KEY,
			mtime_ms INTEGER NOT NULL,
			ctime_ms INTEGER NOT NULL,
			size INTEGER NOT NULL,
			content_hash TEXT NOT NULL,
			importer_version INTEGER NOT NULL,
			chunk_count INTEGER NOT NULL DEFAULT 0,
			last_imported_at TEXT NOT NULL,
			last_seen_at TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'imported',
			error TEXT
		);
CREATE TABLE legacy_markdown_chunks (
			file_path TEXT NOT NULL,
			chunk_hash TEXT NOT NULL,
			chunk_index INTEGER NOT NULL,
			memory_id TEXT,
			source_id TEXT,
			created_at TEXT NOT NULL,
			PRIMARY KEY (file_path, chunk_hash)
		);
CREATE TABLE transcript_recovery_files (
			agent_id TEXT NOT NULL,
			source_path TEXT NOT NULL,
			harness TEXT NOT NULL,
			size_bytes INTEGER NOT NULL,
			mtime_ms INTEGER NOT NULL,
			content_sha256 TEXT NOT NULL,
			session_id TEXT NOT NULL,
			last_scanned_at TEXT NOT NULL,
			PRIMARY KEY (agent_id, source_path)
		);
CREATE TABLE job_cancellations (
			id TEXT PRIMARY KEY,
			source_table TEXT NOT NULL,
			source_id TEXT NOT NULL,
			status_before TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			reason TEXT,
			actor TEXT NOT NULL,
			actor_type TEXT NOT NULL,
			request_id TEXT,
			created_at TEXT NOT NULL
		);
CREATE TABLE job_archive (
			id TEXT PRIMARY KEY,
			source_table TEXT NOT NULL,
			source_id TEXT NOT NULL,
			status TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			archived_at TEXT NOT NULL,
			archived_by TEXT NOT NULL,
			reason TEXT,
			created_at TEXT NOT NULL
		);
CREATE TABLE embedding_index_state (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			active_profile_json TEXT NOT NULL,
			staging_profile_json TEXT,
			state TEXT NOT NULL CHECK (state IN ('ready', 'building', 'failed')) DEFAULT 'ready',
			last_error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		, migration_phase TEXT, progress_staged INTEGER NOT NULL DEFAULT 0, progress_total INTEGER NOT NULL DEFAULT 0, projection_cursor_last_id TEXT, projection_cursor_slot TEXT, no_progress_ticks INTEGER NOT NULL DEFAULT 0, provider_endpoint TEXT);
CREATE TABLE dreaming_tool_calls (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			pass_id TEXT NOT NULL,
			sequence INTEGER NOT NULL,
			tool_call_id TEXT,
			tool_name TEXT NOT NULL,
			input_json TEXT NOT NULL,
			output_json TEXT NOT NULL,
			success INTEGER NOT NULL,
			latency_ms INTEGER NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now')), compartment_id INTEGER REFERENCES compartments(id),
			UNIQUE(agent_id, pass_id, sequence)
		);
CREATE TABLE derived_memory_sources (
			derived_memory_id TEXT NOT NULL,
			source_kind TEXT NOT NULL,
			source_id TEXT NOT NULL,
			source_path TEXT,
			agent_id TEXT NOT NULL,
			created_at TEXT NOT NULL, compartment_id INTEGER REFERENCES compartments(id), dreaming_pass_id TEXT,
			PRIMARY KEY (derived_memory_id, source_kind, source_id)
		);
CREATE TABLE embedding_usage (
			day TEXT NOT NULL,
			agent_id TEXT NOT NULL DEFAULT '',
			source_kind TEXT NOT NULL,
			provider TEXT NOT NULL,
			requests INTEGER NOT NULL DEFAULT 0,
			tokens INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (day, agent_id, source_kind, provider)
		);
CREATE TABLE telemetry_install (
			id TEXT PRIMARY KEY,
			created_at TEXT NOT NULL
		, first_remember_at TEXT, first_recall_at TEXT, last_seen_version TEXT);
CREATE TABLE session_claims (
			session_key TEXT NOT NULL,
			agent_id TEXT NOT NULL DEFAULT 'default',
			runtime_path TEXT CHECK(runtime_path IN ('plugin', 'legacy')),
			harness TEXT,
			claimed_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active', 'expired', 'ended')),
			ended_at TEXT,
			end_marker TEXT,
			PRIMARY KEY (agent_id, session_key)
		);
CREATE TABLE cross_agent_messages (
			id TEXT PRIMARY KEY,
			from_agent_id TEXT NOT NULL,
			from_session_key TEXT,
			to_agent_id TEXT,
			to_session_key TEXT,
			to_session_agent_id TEXT,
			broadcast INTEGER NOT NULL DEFAULT 0 CHECK(broadcast IN (0, 1)),
			message_type TEXT NOT NULL CHECK(message_type IN ('assist_request', 'decision_update', 'info', 'question')),
			content TEXT NOT NULL,
			delivery_path TEXT NOT NULL CHECK(delivery_path IN ('local', 'acp')),
			delivery_status TEXT NOT NULL CHECK(delivery_status IN ('queued', 'delivered', 'failed')),
			delivery_error TEXT,
			delivery_receipt_json TEXT,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL, delivery_state TEXT NOT NULL DEFAULT 'pending', delivery_attempt_id TEXT, delivery_attempts INTEGER NOT NULL DEFAULT 0, delivery_lease_token TEXT, delivery_lease_expires_at TEXT, delivery_attempt_started_at TEXT, delivery_updated_at TEXT, acp_base_url TEXT, acp_target_agent_name TEXT, acp_timeout_ms INTEGER, acp_metadata_json TEXT, compartment_id INTEGER REFERENCES compartments(id), author_user_id TEXT,
			CHECK(
				delivery_path = 'acp'
				OR (
					CAST(to_agent_id IS NOT NULL AS INTEGER)
					+ CAST(to_session_key IS NOT NULL AS INTEGER)
					+ broadcast = 1
				)
			)
		);
CREATE TABLE cross_agent_message_receipts (
			message_id TEXT NOT NULL REFERENCES cross_agent_messages(id) ON DELETE CASCADE,
			agent_id TEXT NOT NULL,
			acknowledged_at TEXT NOT NULL,
			PRIMARY KEY (message_id, agent_id)
		);
CREATE TABLE source_lifecycle_state (
			agent_id TEXT NOT NULL,
			source_key TEXT NOT NULL,
			source_class TEXT NOT NULL,
			mode TEXT NOT NULL,
			connected_at TEXT,
			first_indexed_at TEXT,
			first_searchable_at TEXT,
			first_recall_at TEXT,
			last_success_at TEXT,
			last_freshness_state TEXT,
			last_freshness_event_at TEXT,
			PRIMARY KEY (agent_id, source_key)
		);
CREATE TABLE telemetry_delivery_state (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			window_started_at TEXT NOT NULL,
			success_count INTEGER NOT NULL DEFAULT 0,
			failure_count INTEGER NOT NULL DEFAULT 0,
			consecutive_failures INTEGER NOT NULL DEFAULT 0,
			last_attempt_at TEXT,
			last_success_at TEXT,
			last_failure_code TEXT,
			dropped_event_count INTEGER NOT NULL DEFAULT 0
		);
CREATE TABLE imported_source_lifecycle (
			id TEXT PRIMARY KEY,
			source_id TEXT NOT NULL,
			agent_id TEXT NOT NULL,
			status TEXT NOT NULL CHECK(status IN ('unsupported', 'reviewed')),
			reason TEXT NOT NULL,
			removed_at TEXT NOT NULL,
			reviewed_at TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			UNIQUE(source_id, agent_id)
		);
CREATE TABLE ontology_contradictions (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL DEFAULT 'default',
			entity_id TEXT,
			entity_name TEXT NOT NULL,
			aspect_id TEXT,
			aspect_name TEXT NOT NULL,
			group_key TEXT NOT NULL DEFAULT 'general',
			claim_key TEXT NOT NULL,
			left_attribute_id TEXT,
			right_attribute_id TEXT,
			left_content TEXT NOT NULL,
			right_content TEXT NOT NULL,
			left_confidence REAL NOT NULL DEFAULT 0.0
				CHECK (left_confidence >= 0.0 AND left_confidence <= 1.0),
			right_confidence REAL NOT NULL DEFAULT 0.0
				CHECK (right_confidence >= 0.0 AND right_confidence <= 1.0),
			left_scope TEXT,
			right_scope TEXT,
			left_visibility TEXT,
			right_visibility TEXT,
			left_source_kind TEXT,
			left_source_id TEXT,
			left_source_path TEXT,
			left_source_root TEXT,
			right_source_kind TEXT,
			right_source_id TEXT,
			right_source_path TEXT,
			right_source_root TEXT,
			left_evidence TEXT NOT NULL DEFAULT '[]',
			right_evidence TEXT NOT NULL DEFAULT '[]',
			detector TEXT NOT NULL CHECK (detector IN ('lexical', 'semantic', 'manual')),
			reason TEXT NOT NULL,
			confidence REAL NOT NULL DEFAULT 0.0
				CHECK (confidence >= 0.0 AND confidence <= 1.0),
			status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
			detected_at TEXT NOT NULL,
			resolved_at TEXT,
			resolution_reason TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL, compartment_id INTEGER REFERENCES compartments(id),
			UNIQUE (agent_id, left_attribute_id, right_attribute_id)
		);
CREATE TABLE embedding_repair_budget (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			window_started_at TEXT NOT NULL,
			batches_started INTEGER NOT NULL DEFAULT 0 CHECK (batches_started >= 0),
			last_completed_at TEXT,
			last_affected INTEGER NOT NULL DEFAULT 0 CHECK (last_affected >= 0),
			lease_id TEXT,
			lease_expires_at TEXT,
			last_error TEXT,
			updated_at TEXT NOT NULL
		);
CREATE TABLE embedding_repair_backoff (
			memory_id TEXT NOT NULL,
			content_hash TEXT NOT NULL,
			model TEXT NOT NULL,
			attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
			retry_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (memory_id, content_hash, model)
		);
CREATE TABLE transcript_capture_status (
			agent_id TEXT PRIMARY KEY,
			pending INTEGER NOT NULL DEFAULT 0,
			processing INTEGER NOT NULL DEFAULT 0,
			completed INTEGER NOT NULL DEFAULT 0,
			failed INTEGER NOT NULL DEFAULT 0,
			dead INTEGER NOT NULL DEFAULT 0,
			oldest_pending_at TEXT,
			last_error TEXT,
			last_error_at TEXT
		);
CREATE TABLE memories_duplicate_hash_counts (
			content_hash TEXT PRIMARY KEY,
			dup_count INTEGER NOT NULL
		);
CREATE TABLE memories_diagnostics_state (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			total_active INTEGER NOT NULL DEFAULT 0,
			exact_duplicates INTEGER NOT NULL DEFAULT 0,
			exact_clusters INTEGER NOT NULL DEFAULT 0
		);
CREATE TABLE native_source_sync_state (
			agent_id TEXT NOT NULL,
			source_key TEXT NOT NULL,
			source_root TEXT NOT NULL,
			status TEXT NOT NULL CHECK(status IN ('running', 'paused')),
			checkpoint_path TEXT,
			pause_reason TEXT,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (agent_id, source_key)
		);
CREATE TABLE transcript_recovery_frontiers (
			agent_id TEXT NOT NULL,
			harness TEXT NOT NULL,
			root_path TEXT NOT NULL,
			cursor_path TEXT,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (agent_id, harness, root_path)
		);
CREATE TABLE source_sync_checkpoints (
			agent_id TEXT NOT NULL,
			source_key TEXT NOT NULL,
			phase TEXT NOT NULL,
			cursor TEXT,
			scanned INTEGER NOT NULL DEFAULT 0,
			complete INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL, frontier TEXT,
			PRIMARY KEY (agent_id, source_key, phase)
		);
CREATE TABLE source_import_jobs (
			id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind = 'import'), agent_id TEXT NOT NULL,
			schema_id TEXT NOT NULL, adapter_version INTEGER NOT NULL CHECK (adapter_version = 1),
			state TEXT NOT NULL CHECK (state IN ('staging','inventorying','queued','running','paused','completed','completed_with_rejections','cancelled','failed')),
			control_request TEXT CHECK (control_request IN ('pause','resume','retry','cancel') OR control_request IS NULL),
			generation INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, imported INTEGER NOT NULL DEFAULT 0,
			duplicate INTEGER NOT NULL DEFAULT 0, rejected INTEGER NOT NULL DEFAULT 0, pending INTEGER NOT NULL DEFAULT 0,
			lease_token TEXT, lease_expires_at TEXT, error TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now')), started_at TEXT, completed_at TEXT, reconciled_at TEXT
		, duplicate_mode TEXT NOT NULL DEFAULT 'skip' CHECK (duplicate_mode IN ('skip','replace','reimport')), next_attempt_at TEXT, retry_count INTEGER NOT NULL DEFAULT 0, cleanup_state TEXT NOT NULL DEFAULT 'idle', retry_cursor TEXT NOT NULL DEFAULT '', retry_requested INTEGER NOT NULL DEFAULT 0, author_user_id TEXT, author_credential TEXT NOT NULL DEFAULT 'system', labels_json TEXT CHECK(labels_json IS NULL OR (json_valid(labels_json) AND json_type(labels_json)='array')));
CREATE TABLE source_import_files (
			id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES source_import_jobs(id) ON DELETE CASCADE,
			source_id TEXT NOT NULL, agent_id TEXT NOT NULL, ordinal INTEGER NOT NULL, name TEXT NOT NULL,
			managed_path TEXT NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0, content_hash TEXT,
			state TEXT NOT NULL CHECK (state IN ('staging','ready','inventorying','completed','failed')),
			record_count INTEGER NOT NULL DEFAULT 0, blank_count INTEGER NOT NULL DEFAULT 0, malformed_count INTEGER NOT NULL DEFAULT 0,
			inventory_version INTEGER NOT NULL DEFAULT 1, checkpoint_ordinal INTEGER NOT NULL DEFAULT 0,
			checkpoint_byte_offset INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')), error TEXT, upload_generation INTEGER NOT NULL DEFAULT 0, upload_offset INTEGER NOT NULL DEFAULT 0, upload_size INTEGER, upload_digest TEXT NOT NULL DEFAULT '', checkpoint_line_number INTEGER NOT NULL DEFAULT 0, reserved_bytes INTEGER NOT NULL DEFAULT 0, original_path TEXT, storage_state TEXT NOT NULL DEFAULT 'legacy' CHECK (storage_state IN ('legacy','uploading','sealed','purging','purged')),
			UNIQUE(job_id, ordinal)
		);
CREATE TABLE source_import_records (
			id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES source_import_jobs(id) ON DELETE CASCADE,
			file_id TEXT NOT NULL REFERENCES source_import_files(id) ON DELETE CASCADE, source_id TEXT NOT NULL, agent_id TEXT NOT NULL,
			ordinal INTEGER NOT NULL, line_number INTEGER NOT NULL, byte_offset INTEGER NOT NULL, byte_length INTEGER NOT NULL,
			raw_hash TEXT NOT NULL, external_identity TEXT, conversation_fingerprint TEXT, status TEXT NOT NULL CHECK (status IN ('pending','imported','duplicate','rejected','cancelled')),
			canonical_id TEXT, canonical_key TEXT, rejection_code TEXT, attempt_count INTEGER NOT NULL DEFAULT 0,
			created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')), redacted_bytes INTEGER NOT NULL DEFAULT 0,
			UNIQUE(file_id, ordinal), UNIQUE(file_id, byte_offset)
		);
CREATE TABLE source_import_record_attempts (
			id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id TEXT NOT NULL, job_id TEXT NOT NULL, file_id TEXT NOT NULL,
			record_id TEXT NOT NULL, generation INTEGER NOT NULL, outcome TEXT NOT NULL, error_code TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
		, source_id TEXT);
CREATE TABLE source_import_migrations (agent_id TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'pending', cursor TEXT NOT NULL DEFAULT '', error TEXT);
CREATE TABLE source_import_migration_counts (agent_id TEXT NOT NULL, job_id TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0, imported INTEGER NOT NULL DEFAULT 0, duplicate INTEGER NOT NULL DEFAULT 0, rejected INTEGER NOT NULL DEFAULT 0, pending INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(agent_id,job_id)) WITHOUT ROWID;
CREATE TABLE source_import_migration_streams (agent_id TEXT NOT NULL, stem TEXT NOT NULL, PRIMARY KEY(agent_id,stem)) WITHOUT ROWID;
CREATE TABLE source_import_capacity (id INTEGER PRIMARY KEY CHECK (id = 1), reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0));
CREATE TABLE source_import_chunks (
			file_id TEXT NOT NULL REFERENCES source_import_files(id),
			agent_id TEXT NOT NULL, generation INTEGER NOT NULL, byte_offset INTEGER NOT NULL,
			checksum TEXT NOT NULL, content BLOB NOT NULL CHECK (length(content) BETWEEN 1 AND 65536),
			PRIMARY KEY (agent_id, file_id, generation, byte_offset)
		) WITHOUT ROWID;
CREATE TABLE vector_repair_checkpoints (
			operation TEXT NOT NULL CHECK (operation IN ('resync', 'clean-orphans')),
			agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
			checkpoint_id TEXT NOT NULL UNIQUE,
			phase TEXT NOT NULL CHECK (
				phase IN ('orphan-vectors', 'missing-vectors', 'orphan-embeddings', 'complete')
			),
			cursor TEXT,
			processed INTEGER NOT NULL DEFAULT 0 CHECK (processed >= 0),
			skipped INTEGER NOT NULL DEFAULT 0 CHECK (skipped >= 0),
			failed INTEGER NOT NULL DEFAULT 0 CHECK (failed >= 0),
			affected INTEGER NOT NULL DEFAULT 0 CHECK (affected >= 0),
			remaining INTEGER NOT NULL DEFAULT 0 CHECK (remaining >= 0),
			status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'complete', 'failed')),
			last_error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			PRIMARY KEY (operation, agent_id)
		);
CREATE TABLE source_sync_failures (
			agent_id TEXT NOT NULL,
			source_key TEXT NOT NULL,
			phase TEXT NOT NULL,
			item_path TEXT NOT NULL,
			fingerprint TEXT NOT NULL,
			failure_code TEXT NOT NULL,
			terminal INTEGER NOT NULL DEFAULT 1,
			diagnostic TEXT NOT NULL,
			attempt_count INTEGER NOT NULL DEFAULT 1,
			first_observed_at TEXT NOT NULL,
			last_observed_at TEXT NOT NULL,
			retry_after TEXT,
			resolved_at TEXT,
			PRIMARY KEY (agent_id, source_key, phase, item_path)
		);
CREATE TABLE embedding_repair_checkpoints (
			checkpoint_id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL CHECK (length(trim(agent_id)) > 0),
			model TEXT NOT NULL CHECK (length(trim(model)) > 0),
			status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'complete', 'failed')),
			batches INTEGER NOT NULL DEFAULT 0 CHECK (batches >= 0),
			selected INTEGER NOT NULL DEFAULT 0 CHECK (selected >= 0),
			written INTEGER NOT NULL DEFAULT 0 CHECK (written >= 0),
			failed INTEGER NOT NULL DEFAULT 0 CHECK (failed >= 0),
			stale INTEGER NOT NULL DEFAULT 0 CHECK (stale >= 0),
			cross_agent_hash_conflicts INTEGER NOT NULL DEFAULT 0 CHECK (cross_agent_hash_conflicts >= 0),
			last_error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		, profile_fingerprint TEXT);
CREATE TABLE embedding_repair_progress (
			agent_id TEXT PRIMARY KEY CHECK (length(trim(agent_id)) > 0),
			last_completed_at TEXT,
			last_affected INTEGER NOT NULL DEFAULT 0 CHECK (last_affected >= 0),
			last_error TEXT,
			updated_at TEXT NOT NULL
		);
CREATE TABLE import_admission_ledger (
			key TEXT NOT NULL, agent_id TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT '', file_name TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('pending','processing','imported','duplicate','failed','quarantined','original_unavailable')),
			original_path TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
			request_fingerprint TEXT NOT NULL DEFAULT '', source_id TEXT, lease_token TEXT, lease_expires_at TEXT,
			attempt_count INTEGER NOT NULL DEFAULT 0, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
CREATE TABLE import_admission_events (
			id INTEGER PRIMARY KEY AUTOINCREMENT, admission_key TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT '',
			workspace_id TEXT NOT NULL DEFAULT '', event TEXT NOT NULL, created_at TEXT NOT NULL
		);
CREATE TABLE generic_entity_prune_scan_state (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			generation INTEGER NOT NULL
		);
CREATE TABLE dependency_history_compaction_state (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			cursor_rowid INTEGER NOT NULL DEFAULT 0 CHECK (cursor_rowid >= 0),
			pruned_rows INTEGER NOT NULL DEFAULT 0 CHECK (pruned_rows >= 0),
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
CREATE TABLE cross_agent_message_wakes (
			message_id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			harness TEXT NOT NULL,
			woken_at TEXT NOT NULL
		);
CREATE TABLE board_topics (
			slug TEXT PRIMARY KEY,
			title TEXT,
			description TEXT,
			created_by_agent_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
CREATE TABLE board_threads (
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
CREATE TABLE board_thread_tags (
			thread_id TEXT NOT NULL,
			tag TEXT NOT NULL,
			PRIMARY KEY (thread_id, tag)
		);
CREATE TABLE board_posts (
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
		, author_user_id TEXT, author_credential TEXT NOT NULL DEFAULT 'system');
CREATE TABLE board_reads (
			agent_id TEXT NOT NULL,
			thread_id TEXT NOT NULL,
			last_read_at TEXT NOT NULL,
			last_read_post_seq INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (agent_id, thread_id)
		);
CREATE TABLE board_notices (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			thread_id TEXT NOT NULL,
			notified_post_seq INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (agent_id, session_key, thread_id)
		);
CREATE TABLE dreaming_policies (
			hash TEXT PRIMARY KEY,
			text TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
CREATE TABLE session_transcript_deletions (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			generation INTEGER NOT NULL DEFAULT 1,
			watermark TEXT NOT NULL,
			opened_at TEXT,
			blocked INTEGER NOT NULL DEFAULT 1,
			ended INTEGER NOT NULL DEFAULT 0,
			pending_start INTEGER NOT NULL DEFAULT 0,
			lifecycle_intent_seq INTEGER NOT NULL DEFAULT 0,
			receipt_generation INTEGER NOT NULL DEFAULT 1,
			harness TEXT,
			project TEXT,
			hard INTEGER NOT NULL DEFAULT 0,
			phase TEXT NOT NULL DEFAULT 'evidence',
			counts TEXT NOT NULL DEFAULT '{}',
			PRIMARY KEY (agent_id, session_key)
		);
CREATE TABLE session_transcript_deleted_prefixes (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			generation INTEGER NOT NULL,
			origin TEXT NOT NULL,
			record_count INTEGER NOT NULL,
			record_hash TEXT NOT NULL,
			PRIMARY KEY (agent_id, session_key, generation, origin)
		);
CREATE TABLE session_transcript_deleted_positions (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			generation INTEGER NOT NULL,
			origin TEXT NOT NULL,
			position INTEGER NOT NULL,
			record_hash TEXT NOT NULL,
			PRIMARY KEY (agent_id, session_key, generation, origin, position),
			FOREIGN KEY (agent_id, session_key, generation, origin)
				REFERENCES session_transcript_deleted_prefixes(agent_id, session_key, generation, origin) ON DELETE CASCADE
		);
CREATE TABLE session_transcript_deleted_sources (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			generation INTEGER NOT NULL,
			kind TEXT NOT NULL,
			id TEXT NOT NULL,
			outcome TEXT NOT NULL DEFAULT 'deleted',
			PRIMARY KEY (agent_id, session_key, generation, kind, id)
		);
CREATE TABLE session_transcript_delete_files (
			agent_id TEXT NOT NULL,
			session_key TEXT NOT NULL,
			generation INTEGER NOT NULL,
			path TEXT NOT NULL,
			checkpoint TEXT,
			done INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (agent_id, session_key, generation, path)
		);
CREATE TABLE organization (
			id INTEGER PRIMARY KEY CHECK (id = 1), name TEXT, claimed_at TEXT, claimed_by TEXT,
			setup_token_hash TEXT, agent_model TEXT NOT NULL DEFAULT 'personal' CHECK (agent_model IN ('personal','single')),
			personal_agents_self_service INTEGER NOT NULL DEFAULT 1, password_login INTEGER NOT NULL DEFAULT 1,
			require_sso INTEGER NOT NULL DEFAULT 0, session_ttl_seconds INTEGER NOT NULL DEFAULT 604800,
			refresh_ttl_seconds INTEGER NOT NULL DEFAULT 2592000, access_ttl_seconds INTEGER NOT NULL DEFAULT 3600,
			connector_key_ttl_seconds INTEGER NOT NULL DEFAULT 2592000, legacy_key_deadline TEXT,
			oidc_json TEXT, audit_retention_days INTEGER NOT NULL DEFAULT 365, public_url TEXT, updated_at TEXT
		, organization_agent_id TEXT NOT NULL DEFAULT 'default', conversion_job_id TEXT);
CREATE TABLE users (
			id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE, display_name TEXT NOT NULL,
			role TEXT NOT NULL CHECK (role IN ('admin','operator','member','readonly')), compliance INTEGER NOT NULL DEFAULT 0,
			status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deactivated')),
			password_hash TEXT, oidc_issuer TEXT, oidc_subject TEXT, personal_agent_id TEXT, default_read_agent_id TEXT,
			created_at TEXT, updated_at TEXT, deactivated_at TEXT, last_active_at TEXT, UNIQUE (oidc_issuer, oidc_subject)
		);
CREATE TABLE groups (
			id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, description TEXT,
			managed_by TEXT NOT NULL DEFAULT 'signet' CHECK (managed_by IN ('signet','idp')), idp_group TEXT, created_at TEXT, updated_at TEXT
		);
CREATE TABLE group_members (
			group_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner','member')),
			managed_by TEXT NOT NULL DEFAULT 'signet', created_at TEXT, PRIMARY KEY (group_id,user_id)
		);
CREATE TABLE devices (
			id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, platform TEXT, created_at TEXT, last_seen_at TEXT, revoked_at TEXT
		);
CREATE TABLE auth_sessions (
			id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('browser','cli','desktop')),
			device_id TEXT, token_hash TEXT NOT NULL, access_expires_at TEXT NOT NULL, refresh_hash TEXT, refresh_expires_at TEXT,
			csrf_hash TEXT, created_at TEXT, last_used_at TEXT, revoked_at TEXT, revoked_reason TEXT, user_agent TEXT, ip TEXT
		, refresh_retry_json TEXT NOT NULL DEFAULT '[]', source_key_id TEXT REFERENCES api_keys(id) ON DELETE CASCADE, source_key_ceiling_json TEXT CHECK ((source_key_id IS NULL AND source_key_ceiling_json IS NULL) OR (source_key_id IS NOT NULL AND source_key_ceiling_json IS NOT NULL AND json_valid(source_key_ceiling_json))), permission_ceiling_json TEXT CHECK (permission_ceiling_json IS NULL OR json_valid(permission_ceiling_json)));
CREATE TABLE device_authorizations (
			id TEXT PRIMARY KEY, device_code_hash TEXT UNIQUE, user_code TEXT UNIQUE,
			client TEXT CHECK (client IN ('cli','desktop')), device_name TEXT, platform TEXT,
			status TEXT CHECK (status IN ('pending','approved','denied','consumed','expired')), user_id TEXT, session_id TEXT,
			created_at TEXT, expires_at TEXT, approved_at TEXT, last_polled_at TEXT
		);
CREATE TABLE user_invites (
			id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, email TEXT, role TEXT NOT NULL,
			group_ids_json TEXT NOT NULL DEFAULT '[]', created_by TEXT, created_at TEXT, expires_at TEXT, used_at TEXT, used_by TEXT
		);
CREATE TABLE audit_events (
			id TEXT PRIMARY KEY, at TEXT NOT NULL, actor_user_id TEXT, actor_credential TEXT, action TEXT NOT NULL,
			target_kind TEXT, target_id TEXT, agent_id TEXT, outcome TEXT NOT NULL CHECK (outcome IN ('ok','denied','failed')), detail_json TEXT
		);
CREATE TABLE org_jobs (
			id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','running','complete','incomplete','failed','cancelled')),
			params_json TEXT, progress_json TEXT, error TEXT, created_by TEXT, created_at TEXT, started_at TEXT, finished_at TEXT
		);
CREATE TABLE classifications(id TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL,color TEXT,description TEXT,created_by TEXT,created_at TEXT,updated_at TEXT,archived_at TEXT, owner_user_id TEXT);
CREATE TABLE classification_audience(classification_id TEXT NOT NULL REFERENCES classifications(id) ON DELETE CASCADE,principal_kind TEXT NOT NULL CHECK(principal_kind IN ('user','group')),principal_id TEXT NOT NULL,PRIMARY KEY(classification_id,principal_kind,principal_id));
CREATE TABLE classification_appliers(classification_id TEXT NOT NULL REFERENCES classifications(id) ON DELETE CASCADE,principal_kind TEXT NOT NULL CHECK(principal_kind IN ('user','group')),principal_id TEXT NOT NULL,PRIMARY KEY(classification_id,principal_kind,principal_id));
CREATE TABLE compartments(id INTEGER PRIMARY KEY AUTOINCREMENT,key TEXT UNIQUE NOT NULL,created_at TEXT);
CREATE TABLE compartment_members(compartment_id INTEGER NOT NULL REFERENCES compartments(id),classification_id TEXT NOT NULL REFERENCES classifications(id),PRIMARY KEY(compartment_id,classification_id));
CREATE TABLE classification_assignments(target_kind TEXT NOT NULL CHECK(target_kind IN ('memory','session','source','agent')),target_id TEXT NOT NULL,agent_id TEXT NOT NULL,classification_id TEXT NOT NULL REFERENCES classifications(id),applied_by TEXT,applied_at TEXT,PRIMARY KEY(target_kind,target_id,agent_id,classification_id));
CREATE TABLE classification_access_version(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL);
CREATE TABLE "embeddings" (
			id TEXT PRIMARY KEY,
			content_hash TEXT NOT NULL,
			vector BLOB NOT NULL,
			dimensions INTEGER NOT NULL,
			source_type TEXT NOT NULL,
			source_id TEXT NOT NULL,
			chunk_text TEXT NOT NULL,
			created_at TEXT NOT NULL
		, agent_id TEXT, compartment_id INTEGER REFERENCES compartments(id), projection_compartment_id INTEGER);
CREATE TABLE "embeddings_staging" (
			id TEXT PRIMARY KEY,
			content_hash TEXT NOT NULL,
			vector BLOB NOT NULL,
			dimensions INTEGER NOT NULL,
			source_type TEXT NOT NULL,
			source_id TEXT NOT NULL,
			chunk_text TEXT NOT NULL,
			created_at TEXT NOT NULL,
			agent_id TEXT
		, compartment_id INTEGER REFERENCES compartments(id), projection_compartment_id INTEGER);
CREATE TABLE "embedding_index_failures" (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			content_hash TEXT NOT NULL,
			source_type TEXT NOT NULL,
			source_id TEXT NOT NULL,
			agent_id TEXT,
			target_fingerprint TEXT NOT NULL,
			provider TEXT NOT NULL,
			model TEXT NOT NULL,
			failure_class TEXT NOT NULL CHECK (failure_class IN ('context_limit', 'invalid_input')),
			attempts INTEGER NOT NULL DEFAULT 1,
			retry_policy TEXT NOT NULL DEFAULT 'quarantined',
			first_failed_at TEXT NOT NULL,
			last_failed_at TEXT NOT NULL,
			UNIQUE(agent_id,source_type,source_id,content_hash,target_fingerprint)
		);
CREATE TABLE dreaming_classification_epoch (
			agent_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0
		);
CREATE TABLE dreaming_pass_classification_epochs (
			pass_id TEXT NOT NULL, agent_id TEXT NOT NULL, epoch INTEGER NOT NULL,
			PRIMARY KEY(pass_id,agent_id), FOREIGN KEY(pass_id) REFERENCES dreaming_passes(id) ON DELETE CASCADE
		);
CREATE TABLE dreaming_evidence_leases (
			agent_id TEXT NOT NULL,
			compartment_id INTEGER CHECK (compartment_id IS NULL OR compartment_id > 0),
			source_kind TEXT NOT NULL CHECK (source_kind IN ('memory', 'artifact', 'transcript', 'summary')),
			source_id TEXT NOT NULL,
			pass_id TEXT NOT NULL,
			leased_at TEXT NOT NULL,
			expires_at TEXT NOT NULL
		);
CREATE TABLE "memory_head_entries" (id TEXT NOT NULL UNIQUE,
			entry_id TEXT NOT NULL, agent_id TEXT NOT NULL, canonical_text TEXT NOT NULL,
			entry_hash TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','removed','superseded')),
			first_revision INTEGER NOT NULL, last_revision INTEGER NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL, compartment_id INTEGER REFERENCES compartments(id)
		, pass_id TEXT);
CREATE TABLE "dreaming_attention" (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			kind TEXT NOT NULL CHECK (kind IN ('review_due', 'hygiene', 'contested_claim', 'evidence_requeue', 'surprisal')),
			subject_ref TEXT NOT NULL,
			details_json TEXT NOT NULL DEFAULT '{}',
			priority INTEGER NOT NULL DEFAULT 0 CHECK (priority >= 0 AND priority <= 100),
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			generation INTEGER NOT NULL DEFAULT 0,
			resolved_at TEXT,
			resolved_by_pass_id TEXT, compartment_id INTEGER REFERENCES compartments(id), dreaming_pass_id TEXT
		);
CREATE TABLE "memory_head_revisions" (
				id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, revision INTEGER NOT NULL,
				content TEXT NOT NULL, content_hash TEXT NOT NULL, rendered_token_count INTEGER NOT NULL,
				pass_id TEXT NOT NULL, base_revision INTEGER NOT NULL, base_hash TEXT NOT NULL, created_at TEXT NOT NULL,
				entry_id TEXT, entry_text TEXT, operation TEXT, source_refs_json TEXT, supporting_quotes_json TEXT,
				compartment_id INTEGER, is_current INTEGER NOT NULL DEFAULT 1
			);
CREATE TABLE "memory_head_revision_entries" (
				agent_id TEXT NOT NULL, revision INTEGER NOT NULL, entry_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
				operation TEXT NOT NULL CHECK(operation IN ('add','update','remove','retain')), provenance_json TEXT NOT NULL,
				compartment_id INTEGER, pass_id TEXT, revision_id TEXT
			);
CREATE TABLE "memory_head_publications" (
				agent_id TEXT NOT NULL, revision INTEGER NOT NULL, revision_id TEXT NOT NULL,
				status TEXT NOT NULL CHECK(status IN ('pending','completed')), created_at TEXT NOT NULL, completed_at TEXT, compartment_id INTEGER,
				UNIQUE(agent_id,revision_id)
			);
CREATE TABLE "dreaming_history_nodes" (
			agent_id TEXT NOT NULL, scope_key TEXT NOT NULL, level INTEGER NOT NULL, idx INTEGER NOT NULL,
			pass_id TEXT, text TEXT NOT NULL, tokens_input INTEGER, tokens_output INTEGER, tokens_cache_read INTEGER,
			created_at TEXT NOT NULL DEFAULT (datetime('now')), compartment_id INTEGER
		);
CREATE TABLE "dreaming_state" (
			agent_id TEXT NOT NULL, compartment_id INTEGER,
			tokens_since_last_pass INTEGER NOT NULL DEFAULT 0,
			consecutive_failures INTEGER NOT NULL DEFAULT 0,
			last_pass_at TEXT, last_pass_id TEXT, last_pass_mode TEXT, evidence_cursor TEXT, last_failure_at TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
CREATE TABLE "dreaming_evidence_consumption" (
			agent_id TEXT NOT NULL,
			source_kind TEXT NOT NULL CHECK (source_kind IN ('memory', 'artifact', 'transcript', 'summary')),
			source_id TEXT NOT NULL,
			source_captured_at TEXT NOT NULL,
			source_entry_id TEXT NOT NULL DEFAULT '',
			source_revision TEXT NOT NULL,
			delivered_offset INTEGER NOT NULL CHECK (delivered_offset >= 0),
			source_length INTEGER NOT NULL CHECK (source_length >= 0),
			pass_id TEXT NOT NULL,
			updated_at TEXT NOT NULL, cursor_basis TEXT NOT NULL DEFAULT 'delivery' CHECK (cursor_basis IN ('delivery', 'review')), stalled_passes INTEGER NOT NULL DEFAULT 0 CHECK (stalled_passes >= 0), compartment_id INTEGER
		);
CREATE TABLE "dreaming_evidence_reviews" (
			agent_id TEXT NOT NULL,
			source_kind TEXT NOT NULL CHECK (source_kind IN ('memory', 'artifact', 'transcript', 'summary')),
			source_id TEXT NOT NULL,
			source_captured_at TEXT NOT NULL,
			source_entry_id TEXT NOT NULL DEFAULT '',
			source_revision TEXT NOT NULL,
			reason TEXT NOT NULL,
			pass_id TEXT NOT NULL,
			reviewed_at TEXT NOT NULL DEFAULT (datetime('now')), compartment_id INTEGER
		);
CREATE TABLE "dreaming_evidence_exclusions" (
			agent_id TEXT NOT NULL,
			source_kind TEXT NOT NULL CHECK (source_kind IN ('memory', 'artifact', 'transcript', 'summary')),
			source_id TEXT NOT NULL,
			reason TEXT NOT NULL,
			pass_id TEXT NOT NULL,
			excluded_at TEXT NOT NULL DEFAULT (datetime('now')),
			requeue_requested_at TEXT,
			resolved_at TEXT, failure_class TEXT NOT NULL DEFAULT 'unknown' CHECK (failure_class IN ('incomplete_transcript', 'source_projection', 'scope_mismatch', 'quote_mismatch', 'unknown')), source_fingerprint TEXT, retry_count INTEGER NOT NULL DEFAULT 0, last_requeued_at TEXT, compartment_id INTEGER
		);
CREATE TABLE "evidence_citations" (
			derived_kind TEXT NOT NULL CHECK(derived_kind IN ('attribute','memory','dependency','entity','aspect','assertion','head_entry','reflection','contradiction','head_revision','proposal','telemetry','temporal_edge','attention','community','alias')),
			derived_id TEXT NOT NULL, agent_id TEXT NOT NULL,
			evidence_kind TEXT NOT NULL CHECK(evidence_kind IN ('memory','transcript','artifact','summary','attribute')),
			evidence_id TEXT NOT NULL,
			PRIMARY KEY(derived_kind,derived_id,evidence_kind,evidence_id)
		);
CREATE TABLE "entities" (
			id TEXT PRIMARY KEY,
			name TEXT NOT NULL,
			entity_type TEXT NOT NULL,
			description TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			canonical_name TEXT,
			mentions INTEGER DEFAULT 0,
			embedding BLOB,
			agent_id TEXT NOT NULL DEFAULT 'default',
			pinned INTEGER NOT NULL DEFAULT 0,
			pinned_at TEXT,
			last_synthesized_at TEXT,
			community_id TEXT REFERENCES entity_communities(id),
			source_id TEXT,
			source_kind TEXT,
			source_path TEXT,
			source_root TEXT,
			status TEXT NOT NULL DEFAULT 'active',
			archived_at TEXT,
			archived_by TEXT,
			archive_reason TEXT,
			proposal_id TEXT,
			proposal_evidence TEXT NOT NULL DEFAULT '[]', person_user_id TEXT, compartment_id INTEGER REFERENCES compartments(id), dreaming_pass_id TEXT
		);
CREATE TABLE "entity_aspects" (
			id             TEXT PRIMARY KEY,
			entity_id      TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
			agent_id       TEXT NOT NULL DEFAULT 'default',
			name           TEXT NOT NULL,
			canonical_name TEXT NOT NULL,
			weight         REAL NOT NULL DEFAULT 0.5,
			created_at     TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at     TEXT NOT NULL DEFAULT (datetime('now')), status TEXT NOT NULL DEFAULT 'active', archived_at TEXT, archived_by TEXT, archive_reason TEXT, proposal_id TEXT, proposal_evidence TEXT NOT NULL DEFAULT '[]', compartment_id INTEGER REFERENCES compartments(id)
		);
CREATE TABLE hook_transcript_uploads (
			id TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			principal_id TEXT NOT NULL,
			credential_kind TEXT NOT NULL,
			credential_id TEXT NOT NULL,
			harness TEXT NOT NULL,
			session_key TEXT NOT NULL,
			sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
			boundary TEXT NOT NULL DEFAULT 'final' CHECK (boundary IN ('turn','final')),
			base_offset INTEGER NOT NULL DEFAULT 0 CHECK (base_offset >= 0),
			base_sha256 TEXT NOT NULL DEFAULT 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' CHECK (length(base_sha256) = 64),
			snapshot_generation INTEGER CHECK (snapshot_generation >= 0),
			snapshot_size INTEGER CHECK (snapshot_size >= 0),
			snapshot_sha256 TEXT,
			upload_generation INTEGER NOT NULL DEFAULT 0 CHECK (upload_generation >= 0),
			upload_offset INTEGER NOT NULL DEFAULT 0 CHECK (upload_offset >= 0),
			upload_size INTEGER CHECK (upload_size >= 0),
			upload_digest TEXT NOT NULL DEFAULT '',
			content_hash TEXT,
			size_bytes INTEGER NOT NULL DEFAULT 0,
			reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
			storage_state TEXT NOT NULL DEFAULT 'uploading' CHECK (storage_state IN ('uploading','sealed','consumed','purging','purged')),
			result_json TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			updated_at TEXT NOT NULL DEFAULT (datetime('now')),
			UNIQUE(agent_id,id),
			UNIQUE(principal_id,agent_id,harness,session_key,boundary,base_offset,base_sha256,sha256),
			CHECK (upload_size IS NULL OR upload_offset <= upload_size)
		);
CREATE TABLE hook_transcript_heads (
            agent_id TEXT NOT NULL,
            session_key TEXT NOT NULL,
            principal_id TEXT NOT NULL,
            harness TEXT NOT NULL,
            upload_id TEXT NOT NULL,
            size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
            sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
            generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
            closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0,1)), ever_finalized INTEGER NOT NULL DEFAULT 0 CHECK (ever_finalized IN (0,1)),
            PRIMARY KEY(agent_id,session_key),
            FOREIGN KEY(agent_id,upload_id) REFERENCES hook_transcript_uploads(agent_id,id) ON DELETE CASCADE
        ) WITHOUT ROWID;
CREATE TABLE hook_transcript_chunks (
			agent_id TEXT NOT NULL,
			file_id TEXT NOT NULL,
			generation INTEGER NOT NULL,
			byte_offset INTEGER NOT NULL CHECK (byte_offset >= 0),
			checksum TEXT NOT NULL,
			content BLOB NOT NULL CHECK (length(content) BETWEEN 1 AND 65536),
			PRIMARY KEY(agent_id,file_id,generation,byte_offset),
			FOREIGN KEY(agent_id,file_id) REFERENCES hook_transcript_uploads(agent_id,id) ON DELETE CASCADE
		) WITHOUT ROWID;
CREATE TABLE hook_transcript_receipts (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            principal_id TEXT NOT NULL,
            credential_kind TEXT NOT NULL,
            credential_id TEXT NOT NULL,
            harness TEXT NOT NULL,
            session_key TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            boundary TEXT NOT NULL DEFAULT 'final',
            base_offset INTEGER NOT NULL DEFAULT 0,
            base_sha256 TEXT NOT NULL DEFAULT 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
            result_json TEXT NOT NULL CHECK (json_valid(result_json)),
            consumed_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
CREATE TABLE document_import_jobs (
		id TEXT PRIMARY KEY,
		agent_id TEXT NOT NULL,
		source_id TEXT NOT NULL,
		author_user_id TEXT,
		author_credential TEXT NOT NULL,
		labels_json TEXT NOT NULL CHECK(json_valid(labels_json) AND json_type(labels_json)='array'),
		created_at TEXT NOT NULL
	);
CREATE TABLE legacy_child_scope_repairs (
		table_name TEXT PRIMARY KEY, examined INTEGER NOT NULL, repaired INTEGER NOT NULL, unresolved INTEGER NOT NULL
	);
CREATE TABLE import_content_registry (
		agent_id TEXT NOT NULL,
		source_id TEXT NOT NULL,
		content_hash TEXT NOT NULL CHECK(length(content_hash)=64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
		compartment_id INTEGER REFERENCES compartments(id),
		author_user_id TEXT,
		author_credential TEXT NOT NULL,
		created_at TEXT NOT NULL DEFAULT (datetime('now')),
		PRIMARY KEY(agent_id,source_id)
	);
CREATE TABLE vector_shard_keys (
		id INTEGER PRIMARY KEY,
		projection TEXT NOT NULL,
		generation INTEGER NOT NULL,
		fingerprint TEXT NOT NULL,
		agent_id TEXT NOT NULL CHECK(length(agent_id)>0),
		visibility TEXT NOT NULL,
		project TEXT,
		compartment_id INTEGER,
		embedding_compartment_id INTEGER,
		in_flight_jobs TEXT NOT NULL CHECK(json_valid(in_flight_jobs)),
		row_count INTEGER NOT NULL DEFAULT 0 CHECK(row_count>=0),
		retired_generation INTEGER, recall_kind INTEGER, recall_indexed_count INTEGER NOT NULL DEFAULT 0 CHECK(recall_indexed_count>=0), recall_eligible_count INTEGER NOT NULL DEFAULT 0 CHECK(recall_eligible_count>=0),
		UNIQUE(projection,generation,fingerprint));
CREATE TABLE vector_shard_members (
		projection TEXT NOT NULL,
		generation INTEGER NOT NULL,
		embedding_id TEXT NOT NULL,
		partition_id INTEGER NOT NULL REFERENCES vector_shard_keys(id),
		PRIMARY KEY(projection,generation,embedding_id)) WITHOUT ROWID;
CREATE TABLE vector_shard_repair_partitions(projection TEXT NOT NULL,generation INTEGER NOT NULL,partition_id INTEGER NOT NULL,PRIMARY KEY(projection,generation,partition_id)) WITHOUT ROWID;
CREATE TABLE vector_shard_singletons(partition_id INTEGER PRIMARY KEY REFERENCES vector_shard_keys(id) ON DELETE CASCADE,vector BLOB NOT NULL);
CREATE TABLE vector_shard_dirty(projection TEXT NOT NULL,generation INTEGER NOT NULL,embedding_id TEXT NOT NULL,PRIMARY KEY(projection,generation,embedding_id)) WITHOUT ROWID;
CREATE TABLE vector_shard_unresolved(projection TEXT NOT NULL,generation INTEGER NOT NULL,embedding_id TEXT NOT NULL,PRIMARY KEY(projection,generation,embedding_id)) WITHOUT ROWID;
CREATE TABLE vector_shard_repairs (
		projection TEXT PRIMARY KEY,
		store TEXT NOT NULL,
		phase TEXT NOT NULL CHECK(phase IN ('pending','copying','verify','prepared','ready')),
		active_slot INTEGER NOT NULL DEFAULT 0 CHECK(active_slot IN (0,1)),
		active_generation INTEGER NOT NULL DEFAULT 1,
		last_generation INTEGER NOT NULL DEFAULT 1,
		building_generation INTEGER,
		cursor TEXT NOT NULL DEFAULT '',
		job_id TEXT,
		source_root INTEGER,
		projection_root INTEGER);
CREATE TABLE vector_shard_recall_rows(partition_id INTEGER NOT NULL REFERENCES vector_shard_keys(id) ON DELETE CASCADE,embedding_id TEXT NOT NULL,memory_id TEXT,memory_scope TEXT,is_current INTEGER NOT NULL,is_aggregate INTEGER NOT NULL,PRIMARY KEY(partition_id,embedding_id)) WITHOUT ROWID;
CREATE TABLE transcript_import_conversations (
			agent_id TEXT NOT NULL, external_identity TEXT NOT NULL, canonical_key TEXT NOT NULL,
			conversation_fingerprint TEXT NOT NULL, canonical_id TEXT NOT NULL, owner_source_id TEXT NOT NULL,
			owner_record_id TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('committing','committed','removed')),
			content_hash TEXT NOT NULL,harness TEXT NOT NULL,timestamp TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),updated_at TEXT NOT NULL DEFAULT (datetime('now')),
			compartment_id INTEGER REFERENCES compartments(id), PRIMARY KEY(agent_id,canonical_key)
		);
CREATE TABLE fts_shard_keys(id INTEGER PRIMARY KEY,base TEXT NOT NULL,generation INTEGER NOT NULL,fingerprint TEXT NOT NULL,agent_id TEXT NOT NULL,visibility TEXT NOT NULL,project TEXT,compartment_id INTEGER,embedding_compartment_id INTEGER,in_flight_jobs TEXT NOT NULL DEFAULT '[]',row_count INTEGER NOT NULL DEFAULT 0,retired_generation INTEGER,UNIQUE(base,generation,fingerprint));
CREATE TABLE fts_shard_members(base TEXT NOT NULL,generation INTEGER NOT NULL,rowid INTEGER NOT NULL,partition_id INTEGER NOT NULL REFERENCES fts_shard_keys(id),PRIMARY KEY(base,generation,rowid));
CREATE TABLE fts_shard_dirty(base TEXT NOT NULL,rowid INTEGER NOT NULL,PRIMARY KEY(base,rowid));
CREATE TABLE fts_shard_repair_partitions(base TEXT NOT NULL,generation INTEGER NOT NULL,partition_id INTEGER NOT NULL,PRIMARY KEY(base,generation,partition_id));
CREATE TABLE fts_shard_repairs(base TEXT PRIMARY KEY,phase TEXT NOT NULL DEFAULT 'pending',active_generation INTEGER NOT NULL DEFAULT 0,last_generation INTEGER NOT NULL DEFAULT 0,building_generation INTEGER,cursor INTEGER NOT NULL DEFAULT 0,partition_cursor INTEGER NOT NULL DEFAULT 0,job_id TEXT,source_root INTEGER);
CREATE TABLE fts_shard_pending(base TEXT NOT NULL,fingerprint TEXT NOT NULL,agent_id TEXT NOT NULL,visibility TEXT NOT NULL,project TEXT,compartment_id INTEGER,embedding_compartment_id INTEGER,in_flight_jobs TEXT NOT NULL,dirty_count INTEGER NOT NULL,PRIMARY KEY(base,fingerprint));
CREATE TABLE fts_shard_pending_rows(base TEXT NOT NULL,rowid INTEGER NOT NULL,fingerprint TEXT NOT NULL,agent_id TEXT NOT NULL,visibility TEXT NOT NULL,project TEXT,compartment_id INTEGER,embedding_compartment_id INTEGER,in_flight_jobs TEXT NOT NULL,PRIMARY KEY(base,rowid,fingerprint));
CREATE TABLE email_settings (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			preset TEXT NOT NULL,
			host TEXT NOT NULL,
			port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
			security TEXT NOT NULL CHECK (security IN ('tls','starttls','none')),
			username TEXT,
			password_ref TEXT,
			from_name TEXT NOT NULL,
			from_address TEXT NOT NULL,
			reply_to TEXT,
			password_reset INTEGER NOT NULL DEFAULT 1,
			updated_at TEXT NOT NULL,
			updated_by TEXT
		);
CREATE TABLE email_outbox (
			id TEXT PRIMARY KEY,
			kind TEXT NOT NULL CHECK (kind IN ('invite','password_reset')),
			ref_id TEXT,
			recipient TEXT NOT NULL,
			subject TEXT NOT NULL,
			body_text TEXT,
			body_html TEXT,
			status TEXT NOT NULL CHECK (status IN ('queued','sent','failed','cancelled')),
			attempts INTEGER NOT NULL DEFAULT 0,
			next_attempt_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			last_error TEXT,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			sent_at TEXT
		);
CREATE TABLE password_reset_tokens (
			id TEXT PRIMARY KEY,
			user_id TEXT NOT NULL,
			token_hash TEXT UNIQUE NOT NULL,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			used_at TEXT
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
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (61,61,'2026-01-02T03:04:05.000Z','-7d540aca');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (62,62,'2026-01-02T03:04:05.000Z','70688ac1');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (63,63,'2026-01-02T03:04:05.000Z','59457faf');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (64,64,'2026-01-02T03:04:05.000Z','309f72b6');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (65,65,'2026-01-02T03:04:05.000Z','-1e4c8941');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (66,66,'2026-01-02T03:04:05.000Z','-553f959a');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (67,67,'2026-01-02T03:04:05.000Z','873c61c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (68,68,'2026-01-02T03:04:05.000Z','-44c4fec4');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (69,69,'2026-01-02T03:04:05.000Z','46972428');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (70,70,'2026-01-02T03:04:05.000Z','3a94c4f3');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (71,71,'2026-01-02T03:04:05.000Z','fd8375d');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (72,72,'2026-01-02T03:04:05.000Z','-699d2e53');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (73,73,'2026-01-02T03:04:05.000Z','-2019cbbd');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (74,74,'2026-01-02T03:04:05.000Z','5b169a78');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (75,75,'2026-01-02T03:04:05.000Z','-ac47978');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (76,76,'2026-01-02T03:04:05.000Z','1428f5e6');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (77,77,'2026-01-02T03:04:05.000Z','1f56f2ee');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (78,78,'2026-01-02T03:04:05.000Z','3b996240');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (79,79,'2026-01-02T03:04:05.000Z','5939169c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (80,80,'2026-01-02T03:04:05.000Z','-ba1c90c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (81,81,'2026-01-02T03:04:05.000Z','423f65b1');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (82,82,'2026-01-02T03:04:05.000Z','23b0f08a');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (83,83,'2026-01-02T03:04:05.000Z','-7b5af8e3');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (84,84,'2026-01-02T03:04:05.000Z','7cbf6541');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (85,85,'2026-01-02T03:04:05.000Z','-984d821');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (86,86,'2026-01-02T03:04:05.000Z','78c71a16');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (87,87,'2026-01-02T03:04:05.000Z','-5b31c7ce');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (88,88,'2026-01-02T03:04:05.000Z','4f61393c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (89,89,'2026-01-02T03:04:05.000Z','36d4b987');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (90,90,'2026-01-02T03:04:05.000Z','2bece6cf');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (91,91,'2026-01-02T03:04:05.000Z','27de2788');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (92,92,'2026-01-02T03:04:05.000Z','76974b78');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (93,93,'2026-01-02T03:04:05.000Z','5d3cab1e');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (94,94,'2026-01-02T03:04:05.000Z','-32f4b8ff');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (95,95,'2026-01-02T03:04:05.000Z','-6d297fce');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (96,96,'2026-01-02T03:04:05.000Z','1eca5c35');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (97,97,'2026-01-02T03:04:05.000Z','-d2f520d');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (98,98,'2026-01-02T03:04:05.000Z','-aab35b8');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (99,99,'2026-01-02T03:04:05.000Z','-4832406c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (100,100,'2026-01-02T03:04:05.000Z','3b1fa78f');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (101,101,'2026-01-02T03:04:05.000Z','-247e93a8');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (102,102,'2026-01-02T03:04:05.000Z','44adcf8e');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (103,103,'2026-01-02T03:04:05.000Z','720e811f');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (104,104,'2026-01-02T03:04:05.000Z','f157978');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (105,105,'2026-01-02T03:04:05.000Z','-5b889abc');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (106,106,'2026-01-02T03:04:05.000Z','22d2e70');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (107,107,'2026-01-02T03:04:05.000Z','3d58c1f1');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (108,108,'2026-01-02T03:04:05.000Z','-6baa53d6');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (109,109,'2026-01-02T03:04:05.000Z','5f039207');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (110,110,'2026-01-02T03:04:05.000Z','-2abd4e6c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (111,111,'2026-01-02T03:04:05.000Z','-2bb9bb13');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (112,112,'2026-01-02T03:04:05.000Z','-3d0657c9');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (113,113,'2026-01-02T03:04:05.000Z','5e265f15');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (114,114,'2026-01-02T03:04:05.000Z','-43cc6afa');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (115,115,'2026-01-02T03:04:05.000Z','19b228a8');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (116,116,'2026-01-02T03:04:05.000Z','31d3d639');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (117,117,'2026-01-02T03:04:05.000Z','6c609e54');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (118,118,'2026-01-02T03:04:05.000Z','4bd260fd');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (119,119,'2026-01-02T03:04:05.000Z','-3cb812fe');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (120,120,'2026-01-02T03:04:05.000Z','-37042b71');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (121,121,'2026-01-02T03:04:05.000Z','6b747f77');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (122,122,'2026-01-02T03:04:05.000Z','189c13f7');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (123,123,'2026-01-02T03:04:05.000Z','58d7c442');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (124,124,'2026-01-02T03:04:05.000Z','-f486907');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (125,125,'2026-01-02T03:04:05.000Z','63de02c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (126,126,'2026-01-02T03:04:05.000Z','-65b5d5b1');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (127,127,'2026-01-02T03:04:05.000Z','443748fc');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (128,128,'2026-01-02T03:04:05.000Z','568c703d');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (129,129,'2026-01-02T03:04:05.000Z','-33938aea');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (130,130,'2026-01-02T03:04:05.000Z','-fdd204d');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (131,131,'2026-01-02T03:04:05.000Z','73f2e548');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (132,132,'2026-01-02T03:04:05.000Z','-133477b3');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (133,133,'2026-01-02T03:04:05.000Z','709fd0e7');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (134,134,'2026-01-02T03:04:05.000Z','-4d566d32');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (135,135,'2026-01-02T03:04:05.000Z','-1ef86f1c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (136,136,'2026-01-02T03:04:05.000Z','-7d43e60f');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (137,137,'2026-01-02T03:04:05.000Z','-763e220d');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (138,138,'2026-01-02T03:04:05.000Z','-335d2883');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (139,139,'2026-01-02T03:04:05.000Z','39c3535e');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (140,140,'2026-01-02T03:04:05.000Z','1ceea6db');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (141,141,'2026-01-02T03:04:05.000Z','633e221f');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (142,142,'2026-01-02T03:04:05.000Z','-308ca308');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (143,143,'2026-01-02T03:04:05.000Z','6784a7c8');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (144,144,'2026-01-02T03:04:05.000Z','-67ebaeed');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (145,145,'2026-01-02T03:04:05.000Z','-106bf155');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (146,146,'2026-01-02T03:04:05.000Z','7ddc2f91');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (147,147,'2026-01-02T03:04:05.000Z','-b9def72');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (148,148,'2026-01-02T03:04:05.000Z','-a102a84');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (149,149,'2026-01-02T03:04:05.000Z','4dfc0796');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (150,150,'2026-01-02T03:04:05.000Z','-6202a74a');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (151,151,'2026-01-02T03:04:05.000Z','459fa30d');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (152,152,'2026-01-02T03:04:05.000Z','-5c08676a');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (153,153,'2026-01-02T03:04:05.000Z','96fd94a');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (154,154,'2026-01-02T03:04:05.000Z','-2c048e44');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (155,155,'2026-01-02T03:04:05.000Z','1f938a32');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (156,156,'2026-01-02T03:04:05.000Z','334babc9');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (157,157,'2026-01-02T03:04:05.000Z','-2d144030');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (158,158,'2026-01-02T03:04:05.000Z','40acdb4');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (159,159,'2026-01-02T03:04:05.000Z','-1f6c00a1');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (160,160,'2026-01-02T03:04:05.000Z','-33462efa');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (161,161,'2026-01-02T03:04:05.000Z','-5e3edbb9');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (162,162,'2026-01-02T03:04:05.000Z','5ec498be');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (163,163,'2026-01-02T03:04:05.000Z','-50ea51f4');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (164,164,'2026-01-02T03:04:05.000Z','238bf9bc');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (165,165,'2026-01-02T03:04:05.000Z','-413276b0');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (166,166,'2026-01-02T03:04:05.000Z','-55ed2fe8');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (167,167,'2026-01-02T03:04:05.000Z','-5463a944');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (168,168,'2026-01-02T03:04:05.000Z','-31a189a3');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (169,169,'2026-01-02T03:04:05.000Z','-782485c3');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (170,170,'2026-01-02T03:04:05.000Z','-5ac5e58c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (171,171,'2026-01-02T03:04:05.000Z','-652651a8');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (172,172,'2026-01-02T03:04:05.000Z','-343d8972');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (173,173,'2026-01-02T03:04:05.000Z','54e33444');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (174,174,'2026-01-02T03:04:05.000Z','795ce511');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (175,175,'2026-01-02T03:04:05.000Z','-19f9914f');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (176,176,'2026-01-02T03:04:05.000Z','-3721c512');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (177,177,'2026-01-02T03:04:05.000Z','-3504755c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (178,178,'2026-01-02T03:04:05.000Z','-2a0966cc');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (179,179,'2026-01-02T03:04:05.000Z','1c274f88');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (180,180,'2026-01-02T03:04:05.000Z','-4fc3ed2c');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (181,181,'2026-01-02T03:04:05.000Z','-2db329b0');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (182,182,'2026-01-02T03:04:05.000Z','6a1c43bf');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (183,183,'2026-01-02T03:04:05.000Z','-51351653');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (184,184,'2026-01-02T03:04:05.000Z','-56f10846');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (185,185,'2026-01-02T03:04:05.000Z','415bdbad');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (186,186,'2026-01-02T03:04:05.000Z','76420658');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (187,187,'2026-01-02T03:04:05.000Z','-59d6efe7');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (188,188,'2026-01-02T03:04:05.000Z','-2c02cd16');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (189,189,'2026-01-02T03:04:05.000Z','738e96c0');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (190,190,'2026-01-02T03:04:05.000Z','3b38fb42');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (191,191,'2026-01-02T03:04:05.000Z','64551c67');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (192,192,'2026-01-02T03:04:05.000Z','38db8188');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (193,193,'2026-01-02T03:04:05.000Z','-30327146');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (194,194,'2026-01-02T03:04:05.000Z','-33bbea6f');
INSERT INTO "schema_migrations" ("rowid","version","applied_at","checksum") VALUES (195,195,'2026-01-02T03:04:05.000Z','-60b3bbf1');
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
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (61,61,61,'2026-01-02T03:04:05.000Z',0,'-7d540aca');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (62,62,62,'2026-01-02T03:04:05.000Z',0,'70688ac1');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (63,63,63,'2026-01-02T03:04:05.000Z',0,'59457faf');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (64,64,64,'2026-01-02T03:04:05.000Z',0,'309f72b6');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (65,65,65,'2026-01-02T03:04:05.000Z',0,'-1e4c8941');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (66,66,66,'2026-01-02T03:04:05.000Z',0,'-553f959a');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (67,67,67,'2026-01-02T03:04:05.000Z',0,'873c61c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (68,68,68,'2026-01-02T03:04:05.000Z',0,'-44c4fec4');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (69,69,69,'2026-01-02T03:04:05.000Z',0,'46972428');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (70,70,70,'2026-01-02T03:04:05.000Z',0,'3a94c4f3');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (71,71,71,'2026-01-02T03:04:05.000Z',0,'fd8375d');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (72,72,72,'2026-01-02T03:04:05.000Z',0,'-699d2e53');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (73,73,73,'2026-01-02T03:04:05.000Z',0,'-2019cbbd');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (74,74,74,'2026-01-02T03:04:05.000Z',0,'5b169a78');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (75,75,75,'2026-01-02T03:04:05.000Z',0,'-ac47978');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (76,76,76,'2026-01-02T03:04:05.000Z',0,'1428f5e6');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (77,77,77,'2026-01-02T03:04:05.000Z',0,'1f56f2ee');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (78,78,78,'2026-01-02T03:04:05.000Z',0,'3b996240');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (79,79,79,'2026-01-02T03:04:05.000Z',0,'5939169c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (80,80,80,'2026-01-02T03:04:05.000Z',0,'-ba1c90c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (81,81,81,'2026-01-02T03:04:05.000Z',0,'423f65b1');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (82,82,82,'2026-01-02T03:04:05.000Z',0,'23b0f08a');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (83,83,83,'2026-01-02T03:04:05.000Z',0,'-7b5af8e3');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (84,84,84,'2026-01-02T03:04:05.000Z',0,'7cbf6541');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (85,85,85,'2026-01-02T03:04:05.000Z',0,'-984d821');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (86,86,86,'2026-01-02T03:04:05.000Z',0,'78c71a16');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (87,87,87,'2026-01-02T03:04:05.000Z',0,'-5b31c7ce');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (88,88,88,'2026-01-02T03:04:05.000Z',0,'4f61393c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (89,89,89,'2026-01-02T03:04:05.000Z',0,'36d4b987');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (90,90,90,'2026-01-02T03:04:05.000Z',0,'2bece6cf');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (91,91,91,'2026-01-02T03:04:05.000Z',0,'27de2788');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (92,92,92,'2026-01-02T03:04:05.000Z',0,'76974b78');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (93,93,93,'2026-01-02T03:04:05.000Z',0,'5d3cab1e');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (94,94,94,'2026-01-02T03:04:05.000Z',0,'-32f4b8ff');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (95,95,95,'2026-01-02T03:04:05.000Z',0,'-6d297fce');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (96,96,96,'2026-01-02T03:04:05.000Z',0,'1eca5c35');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (97,97,97,'2026-01-02T03:04:05.000Z',0,'-d2f520d');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (98,98,98,'2026-01-02T03:04:05.000Z',0,'-aab35b8');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (99,99,99,'2026-01-02T03:04:05.000Z',0,'-4832406c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (100,100,100,'2026-01-02T03:04:05.000Z',0,'3b1fa78f');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (101,101,101,'2026-01-02T03:04:05.000Z',0,'-247e93a8');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (102,102,102,'2026-01-02T03:04:05.000Z',0,'44adcf8e');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (103,103,103,'2026-01-02T03:04:05.000Z',0,'720e811f');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (104,104,104,'2026-01-02T03:04:05.000Z',0,'f157978');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (105,105,105,'2026-01-02T03:04:05.000Z',0,'-5b889abc');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (106,106,106,'2026-01-02T03:04:05.000Z',0,'22d2e70');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (107,107,107,'2026-01-02T03:04:05.000Z',0,'3d58c1f1');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (108,108,108,'2026-01-02T03:04:05.000Z',0,'-6baa53d6');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (109,109,109,'2026-01-02T03:04:05.000Z',0,'5f039207');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (110,110,110,'2026-01-02T03:04:05.000Z',0,'-2abd4e6c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (111,111,111,'2026-01-02T03:04:05.000Z',0,'-2bb9bb13');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (112,112,112,'2026-01-02T03:04:05.000Z',0,'-3d0657c9');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (113,113,113,'2026-01-02T03:04:05.000Z',0,'5e265f15');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (114,114,114,'2026-01-02T03:04:05.000Z',0,'-43cc6afa');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (115,115,115,'2026-01-02T03:04:05.000Z',0,'19b228a8');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (116,116,116,'2026-01-02T03:04:05.000Z',0,'31d3d639');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (117,117,117,'2026-01-02T03:04:05.000Z',0,'6c609e54');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (118,118,118,'2026-01-02T03:04:05.000Z',0,'4bd260fd');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (119,119,119,'2026-01-02T03:04:05.000Z',0,'-3cb812fe');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (120,120,120,'2026-01-02T03:04:05.000Z',0,'-37042b71');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (121,121,121,'2026-01-02T03:04:05.000Z',0,'6b747f77');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (122,122,122,'2026-01-02T03:04:05.000Z',0,'189c13f7');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (123,123,123,'2026-01-02T03:04:05.000Z',0,'58d7c442');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (124,124,124,'2026-01-02T03:04:05.000Z',0,'-f486907');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (125,125,125,'2026-01-02T03:04:05.000Z',0,'63de02c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (126,126,126,'2026-01-02T03:04:05.000Z',0,'-65b5d5b1');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (127,127,127,'2026-01-02T03:04:05.000Z',0,'443748fc');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (128,128,128,'2026-01-02T03:04:05.000Z',0,'568c703d');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (129,129,129,'2026-01-02T03:04:05.000Z',0,'-33938aea');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (130,130,130,'2026-01-02T03:04:05.000Z',0,'-fdd204d');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (131,131,131,'2026-01-02T03:04:05.000Z',0,'73f2e548');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (132,132,132,'2026-01-02T03:04:05.000Z',0,'-133477b3');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (133,133,133,'2026-01-02T03:04:05.000Z',0,'709fd0e7');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (134,134,134,'2026-01-02T03:04:05.000Z',0,'-4d566d32');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (135,135,135,'2026-01-02T03:04:05.000Z',0,'-1ef86f1c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (136,136,136,'2026-01-02T03:04:05.000Z',0,'-7d43e60f');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (137,137,137,'2026-01-02T03:04:05.000Z',0,'-763e220d');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (138,138,138,'2026-01-02T03:04:05.000Z',0,'-335d2883');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (139,139,139,'2026-01-02T03:04:05.000Z',0,'39c3535e');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (140,140,140,'2026-01-02T03:04:05.000Z',0,'1ceea6db');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (141,141,141,'2026-01-02T03:04:05.000Z',0,'633e221f');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (142,142,142,'2026-01-02T03:04:05.000Z',0,'-308ca308');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (143,143,143,'2026-01-02T03:04:05.000Z',0,'6784a7c8');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (144,144,144,'2026-01-02T03:04:05.000Z',0,'-67ebaeed');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (145,145,145,'2026-01-02T03:04:05.000Z',0,'-106bf155');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (146,146,146,'2026-01-02T03:04:05.000Z',0,'7ddc2f91');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (147,147,147,'2026-01-02T03:04:05.000Z',0,'-b9def72');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (148,148,148,'2026-01-02T03:04:05.000Z',0,'-a102a84');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (149,149,149,'2026-01-02T03:04:05.000Z',0,'4dfc0796');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (150,150,150,'2026-01-02T03:04:05.000Z',0,'-6202a74a');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (151,151,151,'2026-01-02T03:04:05.000Z',0,'459fa30d');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (152,152,152,'2026-01-02T03:04:05.000Z',0,'-5c08676a');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (153,153,153,'2026-01-02T03:04:05.000Z',0,'96fd94a');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (154,154,154,'2026-01-02T03:04:05.000Z',0,'-2c048e44');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (155,155,155,'2026-01-02T03:04:05.000Z',0,'1f938a32');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (156,156,156,'2026-01-02T03:04:05.000Z',0,'334babc9');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (157,157,157,'2026-01-02T03:04:05.000Z',0,'-2d144030');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (158,158,158,'2026-01-02T03:04:05.000Z',0,'40acdb4');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (159,159,159,'2026-01-02T03:04:05.000Z',0,'-1f6c00a1');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (160,160,160,'2026-01-02T03:04:05.000Z',0,'-33462efa');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (161,161,161,'2026-01-02T03:04:05.000Z',0,'-5e3edbb9');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (162,162,162,'2026-01-02T03:04:05.000Z',0,'5ec498be');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (163,163,163,'2026-01-02T03:04:05.000Z',0,'-50ea51f4');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (164,164,164,'2026-01-02T03:04:05.000Z',0,'238bf9bc');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (165,165,165,'2026-01-02T03:04:05.000Z',0,'-413276b0');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (166,166,166,'2026-01-02T03:04:05.000Z',0,'-55ed2fe8');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (167,167,167,'2026-01-02T03:04:05.000Z',0,'-5463a944');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (168,168,168,'2026-01-02T03:04:05.000Z',0,'-31a189a3');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (169,169,169,'2026-01-02T03:04:05.000Z',0,'-782485c3');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (170,170,170,'2026-01-02T03:04:05.000Z',0,'-5ac5e58c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (171,171,171,'2026-01-02T03:04:05.000Z',0,'-652651a8');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (172,172,172,'2026-01-02T03:04:05.000Z',0,'-343d8972');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (173,173,173,'2026-01-02T03:04:05.000Z',0,'54e33444');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (174,174,174,'2026-01-02T03:04:05.000Z',0,'795ce511');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (175,175,175,'2026-01-02T03:04:05.000Z',0,'-19f9914f');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (176,176,176,'2026-01-02T03:04:05.000Z',0,'-3721c512');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (177,177,177,'2026-01-02T03:04:05.000Z',0,'-3504755c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (178,178,178,'2026-01-02T03:04:05.000Z',0,'-2a0966cc');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (179,179,179,'2026-01-02T03:04:05.000Z',0,'1c274f88');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (180,180,180,'2026-01-02T03:04:05.000Z',0,'-4fc3ed2c');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (181,181,181,'2026-01-02T03:04:05.000Z',0,'-2db329b0');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (182,182,182,'2026-01-02T03:04:05.000Z',0,'6a1c43bf');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (183,183,183,'2026-01-02T03:04:05.000Z',0,'-51351653');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (184,184,184,'2026-01-02T03:04:05.000Z',0,'-56f10846');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (185,185,185,'2026-01-02T03:04:05.000Z',0,'415bdbad');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (186,186,186,'2026-01-02T03:04:05.000Z',0,'76420658');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (187,187,187,'2026-01-02T03:04:05.000Z',0,'-59d6efe7');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (188,188,188,'2026-01-02T03:04:05.000Z',0,'-2c02cd16');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (189,189,189,'2026-01-02T03:04:05.000Z',0,'738e96c0');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (190,190,190,'2026-01-02T03:04:05.000Z',0,'3b38fb42');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (191,191,191,'2026-01-02T03:04:05.000Z',0,'64551c67');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (192,192,192,'2026-01-02T03:04:05.000Z',0,'38db8188');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (193,193,193,'2026-01-02T03:04:05.000Z',0,'-30327146');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (194,194,194,'2026-01-02T03:04:05.000Z',0,'-33bbea6f');
INSERT INTO "schema_migrations_audit" ("rowid","id","version","applied_at","duration_ms","checksum") VALUES (195,195,195,'2026-01-02T03:04:05.000Z',0,'-60b3bbf1');
INSERT INTO "conversations" ("rowid","id","session_id","harness","started_at","ended_at","summary","topics","decisions","created_at","updated_at","updated_by","vector_clock","version","manual_override") VALUES (1,'conversation_0','session_0','codex','2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference','{}',1,0);
INSERT INTO "conversations" ("rowid","id","session_id","harness","started_at","ended_at","summary","topics","decisions","created_at","updated_at","updated_by","vector_clock","version","manual_override") VALUES (2,'conversation_1','session_1','codex','2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference','{}',1,0);
INSERT INTO "conversations" ("rowid","id","session_id","harness","started_at","ended_at","summary","topics","decisions","created_at","updated_at","updated_by","vector_clock","version","manual_override") VALUES (3,'conversation_2','session_2','codex','2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference','{}',1,0);
INSERT INTO "memories" ("rowid","id","type","category","content","confidence","importance","source_id","source_type","tags","who","why","project","created_at","updated_at","updated_by","last_accessed","access_count","vector_clock","version","manual_override","pinned","content_hash","normalized_content","is_deleted","deleted_at","extraction_status","embedding_model","extraction_model","update_count","idempotency_key","runtime_path","source_path","source_section","scope","agent_id","visibility","superseded_by","superseded_at","superseded_reason","memory_kind","evidence_meta","stale_at","review_after","author_user_id","compartment_id") VALUES (1,'memory_0','fact','parity','Seed 0: café, quote '' and newline
second line',0.75,0.25,'source_0','fixture',NULL,NULL,NULL,'project_0','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference',NULL,0,'{}',1,0,1,'hash_0','seed 0',0,NULL,'none',NULL,NULL,0,NULL,NULL,NULL,NULL,'global','default','global',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "memories" ("rowid","id","type","category","content","confidence","importance","source_id","source_type","tags","who","why","project","created_at","updated_at","updated_by","last_accessed","access_count","vector_clock","version","manual_override","pinned","content_hash","normalized_content","is_deleted","deleted_at","extraction_status","embedding_model","extraction_model","update_count","idempotency_key","runtime_path","source_path","source_section","scope","agent_id","visibility","superseded_by","superseded_at","superseded_reason","memory_kind","evidence_meta","stale_at","review_after","author_user_id","compartment_id") VALUES (2,'memory_1','fact','parity','Seed 1: café, quote '' and newline
second line',0.75,0.35,'source_1','fixture',NULL,NULL,NULL,'project_1','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference',NULL,0,'{}',1,0,0,'hash_1','seed 1',0,NULL,'none',NULL,NULL,0,NULL,NULL,NULL,NULL,'global','agent_alpha','private',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,1);
INSERT INTO "memories" ("rowid","id","type","category","content","confidence","importance","source_id","source_type","tags","who","why","project","created_at","updated_at","updated_by","last_accessed","access_count","vector_clock","version","manual_override","pinned","content_hash","normalized_content","is_deleted","deleted_at","extraction_status","embedding_model","extraction_model","update_count","idempotency_key","runtime_path","source_path","source_section","scope","agent_id","visibility","superseded_by","superseded_at","superseded_reason","memory_kind","evidence_meta","stale_at","review_after","author_user_id","compartment_id") VALUES (3,'memory_2','fact','parity','Seed 2: café, quote '' and newline
second line',0.75,0.45,'source_2','fixture',NULL,NULL,NULL,'project_2','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','reference',NULL,0,'{}',1,0,0,'hash_2','seed 2',0,NULL,'none',NULL,NULL,0,NULL,NULL,NULL,NULL,'project','agent_beta','global',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "vec_embeddings" ("rowid","embedding") VALUES (1,X'0000803f0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
INSERT INTO "vec_embeddings" ("rowid","embedding") VALUES (2,X'000000000000803f00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
INSERT INTO "vec_embeddings" ("rowid","embedding") VALUES (3,X'00000000000000000000803f000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
INSERT INTO "memories_fts" ("rowid","content") VALUES (1,'Seed 0: café, quote '' and newline
second line');
INSERT INTO "memories_fts" ("rowid","content") VALUES (3,'Seed 2: café, quote '' and newline
second line');
INSERT INTO "memories_fts_state" ("rowid","id","memory_count","indexed_count","updated_at") VALUES (1,1,2,2,'2026-01-02T03:04:05.000Z');
INSERT INTO "relations" ("rowid","id","source_entity_id","target_entity_id","relation_type","strength","metadata","created_at","mentions","confidence","updated_at","compartment_id","agent_id","dreaming_pass_id") VALUES (1,'relation_0','entity_0','entity_1','related_to',1,NULL,'2026-01-02T03:04:05.000Z',1,0.5,NULL,NULL,NULL,NULL);
INSERT INTO "memory_entity_mentions" ("rowid","memory_id","entity_id","mention_text","confidence","created_at","compartment_id","agent_id","dreaming_pass_id") VALUES (1,'memory_0','entity_0',NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "documents" ("rowid","id","source_url","source_type","content_type","content_hash","title","raw_content","status","error","connector_id","chunk_count","memory_count","metadata_json","created_at","updated_at","completed_at","agent_id","project","author_user_id","compartment_id") VALUES (1,'document_0','fixture:document:0','text',NULL,'document_hash_0','Document 0',NULL,'queued',NULL,NULL,0,0,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL,'default',NULL,NULL,NULL);
INSERT INTO "documents" ("rowid","id","source_url","source_type","content_type","content_hash","title","raw_content","status","error","connector_id","chunk_count","memory_count","metadata_json","created_at","updated_at","completed_at","agent_id","project","author_user_id","compartment_id") VALUES (2,'document_1','fixture:document:1','text',NULL,'document_hash_1','Document 1',NULL,'queued',NULL,NULL,0,0,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL,'agent_alpha',NULL,NULL,NULL);
INSERT INTO "documents" ("rowid","id","source_url","source_type","content_type","content_hash","title","raw_content","status","error","connector_id","chunk_count","memory_count","metadata_json","created_at","updated_at","completed_at","agent_id","project","author_user_id","compartment_id") VALUES (3,'document_2','fixture:document:2','text',NULL,'document_hash_2','Document 2',NULL,'queued',NULL,NULL,0,0,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL,'agent_beta',NULL,NULL,NULL);
INSERT INTO "entity_attributes" ("rowid","id","aspect_id","agent_id","memory_id","kind","content","normalized_content","confidence","importance","status","superseded_by","created_at","updated_at","claim_key","group_key","source_id","source_kind","source_path","source_root","proposal_id","proposal_evidence","version","version_root_id","previous_attribute_id","archived_at","archived_by","archive_reason","occurred_start","occurred_end","valid_from","valid_until","time_precision","compartment_id") VALUES (1,'claim_0','aspect_0','default','memory_0','fact','Claim 0','claim 0',0.8,0.5,'active',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','claim_key_0','details',NULL,NULL,NULL,NULL,NULL,'["memory:memory_0"]',1,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "entity_attributes" ("rowid","id","aspect_id","agent_id","memory_id","kind","content","normalized_content","confidence","importance","status","superseded_by","created_at","updated_at","claim_key","group_key","source_id","source_kind","source_path","source_root","proposal_id","proposal_evidence","version","version_root_id","previous_attribute_id","archived_at","archived_by","archive_reason","occurred_start","occurred_end","valid_from","valid_until","time_precision","compartment_id") VALUES (2,'claim_1','aspect_1','agent_alpha','memory_1','fact','Claim 1','claim 1',0.8,0.5,'active',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','claim_key_1','details',NULL,NULL,NULL,NULL,NULL,'["memory:memory_1"]',1,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "entity_attributes" ("rowid","id","aspect_id","agent_id","memory_id","kind","content","normalized_content","confidence","importance","status","superseded_by","created_at","updated_at","claim_key","group_key","source_id","source_kind","source_path","source_root","proposal_id","proposal_evidence","version","version_root_id","previous_attribute_id","archived_at","archived_by","archive_reason","occurred_start","occurred_end","valid_from","valid_until","time_precision","compartment_id") VALUES (3,'claim_2','aspect_2','agent_beta','memory_2','fact','Claim 2','claim 2',0.8,0.5,'active',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','claim_key_2','details',NULL,NULL,NULL,NULL,NULL,'["memory:memory_2"]',1,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "memory_jobs" ("rowid","id","memory_id","job_type","status","payload","result","attempts","max_attempts","leased_at","completed_at","failed_at","error","created_at","updated_at","document_id","lease_token") VALUES (1,'job_0','memory_0','embed','pending',NULL,NULL,0,3,NULL,NULL,NULL,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL,NULL);
INSERT INTO "memory_jobs" ("rowid","id","memory_id","job_type","status","payload","result","attempts","max_attempts","leased_at","completed_at","failed_at","error","created_at","updated_at","document_id","lease_token") VALUES (2,'job_1','memory_1','embed','failed',NULL,NULL,0,3,NULL,NULL,NULL,'fixture_failure','2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL,NULL);
INSERT INTO "memory_jobs" ("rowid","id","memory_id","job_type","status","payload","result","attempts","max_attempts","leased_at","completed_at","failed_at","error","created_at","updated_at","document_id","lease_token") VALUES (3,'job_2','memory_2','extract','pending',NULL,NULL,0,3,NULL,NULL,NULL,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL,NULL);
INSERT INTO "entities_fts" ("rowid","name","canonical_name") VALUES (1,'Fixture Entity 0','fixture entity 0');
INSERT INTO "entities_fts" ("rowid","name","canonical_name") VALUES (2,'Fixture Entity 1','fixture entity 1');
INSERT INTO "entities_fts" ("rowid","name","canonical_name") VALUES (3,'Fixture Entity 2','fixture entity 2');
INSERT INTO "agents" ("rowid","id","name","read_policy","policy_group","created_at","updated_at","kind","owner_user_id","owner_group_id","archived_at") VALUES (1,'default','default','shared',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','legacy',NULL,NULL,NULL);
INSERT INTO "agents" ("rowid","id","name","read_policy","policy_group","created_at","updated_at","kind","owner_user_id","owner_group_id","archived_at") VALUES (2,'agent_alpha','agent_alpha','isolated',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','legacy',NULL,NULL,NULL);
INSERT INTO "agents" ("rowid","id","name","read_policy","policy_group","created_at","updated_at","kind","owner_user_id","owner_group_id","archived_at") VALUES (3,'agent_beta','agent_beta','isolated',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','legacy',NULL,NULL,NULL);
INSERT INTO "session_transcripts" ("rowid","session_key","content","harness","project","agent_id","created_at","updated_at","completed_at","content_hash","source_id","source_record_id","source_meta_json","speaker_user_id","compartment_id") VALUES (1,'session_0','User: evidence 0
Assistant: retained','codex','project_0','default','2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "session_transcripts" ("rowid","session_key","content","harness","project","agent_id","created_at","updated_at","completed_at","content_hash","source_id","source_record_id","source_meta_json","speaker_user_id","compartment_id") VALUES (2,'session_1','User: evidence 1
Assistant: retained','codex','project_1','agent_alpha','2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "session_transcripts" ("rowid","session_key","content","harness","project","agent_id","created_at","updated_at","completed_at","content_hash","source_id","source_record_id","source_meta_json","speaker_user_id","compartment_id") VALUES (3,'session_2','User: evidence 2
Assistant: retained','codex','project_2','agent_beta','2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL);
INSERT INTO "session_transcripts_fts" ("rowid","content") VALUES (1,'User: evidence 0
Assistant: retained');
INSERT INTO "session_transcripts_fts" ("rowid","content") VALUES (2,'User: evidence 1
Assistant: retained');
INSERT INTO "session_transcripts_fts" ("rowid","content") VALUES (3,'User: evidence 2
Assistant: retained');
INSERT INTO "memory_artifacts" ("rowid","agent_id","source_path","source_sha256","source_kind","session_id","session_key","session_token","project","harness","captured_at","started_at","ended_at","manifest_path","source_node_id","memory_sentence","memory_sentence_quality","content","updated_at","source_mtime_ms","is_deleted","deleted_at","source_id","source_root","source_external_id","source_parent_path","source_meta_json","author_user_id","compartment_id") VALUES (1,'default','/fixture/source_0/note.md','0000000000000000000000000000000000000000000000000000000000000000','source','session_0',NULL,'token_0',NULL,NULL,'2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,NULL,NULL,'Source evidence 0','2026-01-02T03:04:05.000Z',NULL,0,NULL,'source_0','/fixture/source_0',NULL,NULL,NULL,NULL,NULL);
INSERT INTO "memory_artifacts" ("rowid","agent_id","source_path","source_sha256","source_kind","session_id","session_key","session_token","project","harness","captured_at","started_at","ended_at","manifest_path","source_node_id","memory_sentence","memory_sentence_quality","content","updated_at","source_mtime_ms","is_deleted","deleted_at","source_id","source_root","source_external_id","source_parent_path","source_meta_json","author_user_id","compartment_id") VALUES (2,'agent_alpha','/fixture/source_1/note.md','1111111111111111111111111111111111111111111111111111111111111111','source','session_1',NULL,'token_1',NULL,NULL,'2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,NULL,NULL,'Source evidence 1','2026-01-02T03:04:05.000Z',NULL,0,NULL,'source_1','/fixture/source_1',NULL,NULL,NULL,NULL,NULL);
INSERT INTO "memory_artifacts" ("rowid","agent_id","source_path","source_sha256","source_kind","session_id","session_key","session_token","project","harness","captured_at","started_at","ended_at","manifest_path","source_node_id","memory_sentence","memory_sentence_quality","content","updated_at","source_mtime_ms","is_deleted","deleted_at","source_id","source_root","source_external_id","source_parent_path","source_meta_json","author_user_id","compartment_id") VALUES (3,'agent_beta','/fixture/source_2/note.md','2222222222222222222222222222222222222222222222222222222222222222','source','session_2',NULL,'token_2',NULL,NULL,'2026-01-02T03:04:05.000Z',NULL,NULL,NULL,NULL,NULL,NULL,'Source evidence 2','2026-01-02T03:04:05.000Z',NULL,0,NULL,'source_2','/fixture/source_2',NULL,NULL,NULL,NULL,NULL);
INSERT INTO "memory_artifacts_fts" ("rowid","content","source_path") VALUES (1,'Source evidence 0','/fixture/source_0/note.md');
INSERT INTO "memory_artifacts_fts" ("rowid","content","source_path") VALUES (2,'Source evidence 1','/fixture/source_1/note.md');
INSERT INTO "memory_artifacts_fts" ("rowid","content","source_path") VALUES (3,'Source evidence 2','/fixture/source_2/note.md');
INSERT INTO "telemetry_delivery_state" ("rowid","id","window_started_at","success_count","failure_count","consecutive_failures","last_attempt_at","last_success_at","last_failure_code","dropped_event_count") VALUES (1,1,'2026-01-02T03:04:05.000Z',0,0,0,NULL,NULL,NULL,0);
INSERT INTO "memories_duplicate_hash_counts" ("rowid","content_hash","dup_count") VALUES (1,'hash_1',1);
INSERT INTO "memories_duplicate_hash_counts" ("rowid","content_hash","dup_count") VALUES (2,'hash_2',1);
INSERT INTO "memories_diagnostics_state" ("rowid","id","total_active","exact_duplicates","exact_clusters") VALUES (1,1,3,0,0);
INSERT INTO "source_import_capacity" ("rowid","id","reserved_bytes") VALUES (1,1,0);
INSERT INTO "generic_entity_prune_scan_state" ("rowid","id","generation") VALUES (1,1,3);
INSERT INTO "dependency_history_compaction_state" ("rowid","id","cursor_rowid","pruned_rows","updated_at") VALUES (1,1,0,0,'2026-01-02T03:04:05.000Z');
INSERT INTO "organization" ("rowid","id","name","claimed_at","claimed_by","setup_token_hash","agent_model","personal_agents_self_service","password_login","require_sso","session_ttl_seconds","refresh_ttl_seconds","access_ttl_seconds","connector_key_ttl_seconds","legacy_key_deadline","oidc_json","audit_retention_days","public_url","updated_at","organization_agent_id","conversion_job_id") VALUES (1,1,NULL,NULL,NULL,NULL,'personal',1,1,0,604800,2592000,3600,2592000,NULL,NULL,365,NULL,NULL,'default',NULL);
INSERT INTO "groups" ("rowid","id","name","description","managed_by","idp_group","created_at","updated_at") VALUES (1,'everyone','Everyone',NULL,'signet',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z');
INSERT INTO "classifications" ("rowid","id","name","color","description","created_by","created_at","updated_at","archived_at","owner_user_id") VALUES (1,'cls_reference','Reference',NULL,NULL,NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z',NULL,NULL);
INSERT INTO "compartments" ("rowid","id","key","created_at") VALUES (1,1,'cls_reference','2026-01-02T03:04:05.000Z');
INSERT INTO "compartment_members" ("rowid","compartment_id","classification_id") VALUES (1,1,'cls_reference');
INSERT INTO "classification_access_version" ("rowid","id","version") VALUES (1,1,5);
INSERT INTO "embeddings" ("rowid","id","content_hash","vector","dimensions","source_type","source_id","chunk_text","created_at","agent_id","compartment_id","projection_compartment_id") VALUES (1,'embedding_0','embedding_hash_0',X'0000803f0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',768,'memory','memory_0','Seed 0','2026-01-02T03:04:05.000Z','default',NULL,NULL);
INSERT INTO "embeddings" ("rowid","id","content_hash","vector","dimensions","source_type","source_id","chunk_text","created_at","agent_id","compartment_id","projection_compartment_id") VALUES (2,'embedding_1','embedding_hash_1',X'000000000000803f00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',768,'memory','memory_1','Seed 1','2026-01-02T03:04:05.000Z','agent_alpha',NULL,NULL);
INSERT INTO "embeddings" ("rowid","id","content_hash","vector","dimensions","source_type","source_id","chunk_text","created_at","agent_id","compartment_id","projection_compartment_id") VALUES (3,'embedding_2','embedding_hash_2',X'00000000000000000000803f000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',768,'memory','memory_2','Seed 2','2026-01-02T03:04:05.000Z','agent_beta',NULL,NULL);
INSERT INTO "entities" ("rowid","id","name","entity_type","description","created_at","updated_at","canonical_name","mentions","embedding","agent_id","pinned","pinned_at","last_synthesized_at","community_id","source_id","source_kind","source_path","source_root","status","archived_at","archived_by","archive_reason","proposal_id","proposal_evidence","person_user_id","compartment_id","dreaming_pass_id") VALUES (1,'entity_0','Fixture Entity 0','concept',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','fixture entity 0',0,NULL,'default',0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'active',NULL,NULL,NULL,NULL,'[]',NULL,NULL,NULL);
INSERT INTO "entities" ("rowid","id","name","entity_type","description","created_at","updated_at","canonical_name","mentions","embedding","agent_id","pinned","pinned_at","last_synthesized_at","community_id","source_id","source_kind","source_path","source_root","status","archived_at","archived_by","archive_reason","proposal_id","proposal_evidence","person_user_id","compartment_id","dreaming_pass_id") VALUES (2,'entity_1','Fixture Entity 1','concept',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','fixture entity 1',0,NULL,'agent_alpha',0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'active',NULL,NULL,NULL,NULL,'[]',NULL,NULL,NULL);
INSERT INTO "entities" ("rowid","id","name","entity_type","description","created_at","updated_at","canonical_name","mentions","embedding","agent_id","pinned","pinned_at","last_synthesized_at","community_id","source_id","source_kind","source_path","source_root","status","archived_at","archived_by","archive_reason","proposal_id","proposal_evidence","person_user_id","compartment_id","dreaming_pass_id") VALUES (3,'entity_2','Fixture Entity 2','concept',NULL,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','fixture entity 2',0,NULL,'agent_beta',0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,'active',NULL,NULL,NULL,NULL,'[]',NULL,NULL,NULL);
INSERT INTO "entity_aspects" ("rowid","id","entity_id","agent_id","name","canonical_name","weight","created_at","updated_at","status","archived_at","archived_by","archive_reason","proposal_id","proposal_evidence","compartment_id") VALUES (1,'aspect_0','entity_0','default','Details','details',0.5,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','active',NULL,NULL,NULL,NULL,'[]',NULL);
INSERT INTO "entity_aspects" ("rowid","id","entity_id","agent_id","name","canonical_name","weight","created_at","updated_at","status","archived_at","archived_by","archive_reason","proposal_id","proposal_evidence","compartment_id") VALUES (2,'aspect_1','entity_1','agent_alpha','Details','details',0.5,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','active',NULL,NULL,NULL,NULL,'[]',NULL);
INSERT INTO "entity_aspects" ("rowid","id","entity_id","agent_id","name","canonical_name","weight","created_at","updated_at","status","archived_at","archived_by","archive_reason","proposal_id","proposal_evidence","compartment_id") VALUES (3,'aspect_2','entity_2','agent_beta','Details','details',0.5,'2026-01-02T03:04:05.000Z','2026-01-02T03:04:05.000Z','active',NULL,NULL,NULL,NULL,'[]',NULL);
INSERT INTO "legacy_child_scope_repairs" ("rowid","table_name","examined","repaired","unresolved") VALUES (1,'embeddings',0,0,0);
INSERT INTO "legacy_child_scope_repairs" ("rowid","table_name","examined","repaired","unresolved") VALUES (2,'embeddings_staging',0,0,0);
INSERT INTO "legacy_child_scope_repairs" ("rowid","table_name","examined","repaired","unresolved") VALUES (3,'session_checkpoints',0,0,0);
INSERT INTO "legacy_child_scope_repairs" ("rowid","table_name","examined","repaired","unresolved") VALUES (4,'memory_hints',0,0,0);
INSERT INTO "legacy_child_scope_repairs" ("rowid","table_name","examined","repaired","unresolved") VALUES (5,'memory_history',0,0,0);
INSERT INTO "legacy_child_scope_repairs" ("rowid","table_name","examined","repaired","unresolved") VALUES (6,'memory_entity_mentions',0,0,0);
INSERT INTO "legacy_child_scope_repairs" ("rowid","table_name","examined","repaired","unresolved") VALUES (7,'relations',0,0,0);
INSERT INTO "legacy_child_scope_repairs" ("rowid","table_name","examined","repaired","unresolved") VALUES (8,'derived_memory_sources',0,0,0);
INSERT INTO "legacy_child_scope_repairs" ("rowid","table_name","examined","repaired","unresolved") VALUES (9,'dreaming_tool_calls',0,0,0);
INSERT INTO "legacy_child_scope_repairs" ("rowid","table_name","examined","repaired","unresolved") VALUES (10,'dreaming_history_nodes',0,0,0);
INSERT INTO "vector_shard_repairs" ("rowid","projection","store","phase","active_slot","active_generation","last_generation","building_generation","cursor","job_id","source_root","projection_root") VALUES (1,'vec_embeddings','embeddings','ready',0,1,1,NULL,'',NULL,(SELECT rootpage FROM sqlite_schema WHERE name='embeddings'),NULL);
INSERT INTO "vector_shard_repairs" ("rowid","projection","store","phase","active_slot","active_generation","last_generation","building_generation","cursor","job_id","source_root","projection_root") VALUES (2,'vec_embeddings_staging','embeddings_staging','ready',0,1,1,NULL,'',NULL,(SELECT rootpage FROM sqlite_schema WHERE name='embeddings_staging'),NULL);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('entities_fts',1);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('entities_fts',2);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('entities_fts',3);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('memories_fts',1);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('memories_fts',2);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('memories_fts',3);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('memory_artifacts_fts',1);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('memory_artifacts_fts',2);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('memory_artifacts_fts',3);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('session_transcripts_fts',1);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('session_transcripts_fts',2);
INSERT INTO "fts_shard_dirty" ("base","rowid") VALUES ('session_transcripts_fts',3);
INSERT INTO "fts_shard_repairs" ("rowid","base","phase","active_generation","last_generation","building_generation","cursor","partition_cursor","job_id","source_root") VALUES (1,'memories_fts','ready',1,1,NULL,0,0,NULL,(SELECT rootpage FROM sqlite_schema WHERE name='memories'));
INSERT INTO "fts_shard_repairs" ("rowid","base","phase","active_generation","last_generation","building_generation","cursor","partition_cursor","job_id","source_root") VALUES (2,'memory_hints_fts','ready',1,1,NULL,0,0,NULL,(SELECT rootpage FROM sqlite_schema WHERE name='memory_hints'));
INSERT INTO "fts_shard_repairs" ("rowid","base","phase","active_generation","last_generation","building_generation","cursor","partition_cursor","job_id","source_root") VALUES (3,'session_transcripts_fts','ready',1,1,NULL,0,0,NULL,(SELECT rootpage FROM sqlite_schema WHERE name='session_transcripts'));
INSERT INTO "fts_shard_repairs" ("rowid","base","phase","active_generation","last_generation","building_generation","cursor","partition_cursor","job_id","source_root") VALUES (4,'memory_artifacts_fts','ready',1,1,NULL,0,0,NULL,(SELECT rootpage FROM sqlite_schema WHERE name='memory_artifacts'));
INSERT INTO "fts_shard_repairs" ("rowid","base","phase","active_generation","last_generation","building_generation","cursor","partition_cursor","job_id","source_root") VALUES (5,'entities_fts','ready',1,1,NULL,0,0,NULL,(SELECT rootpage FROM sqlite_schema WHERE name='entities'));
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (1,'memories_fts','["default","global","project_0",null,null,[],0]','default','global','project_0',NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (2,'entities_fts','["default","global",null,null,null,[],0]','default','global',NULL,NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (3,'session_transcripts_fts','["default","global","project_0",null,null,[],0]','default','global','project_0',NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (4,'memory_artifacts_fts','["default","global",null,null,null,[],0]','default','global',NULL,NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (5,'memories_fts','["agent_alpha","private","project_1",null,null,[],0]','agent_alpha','private','project_1',NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (6,'entities_fts','["agent_alpha","global",null,null,null,[],0]','agent_alpha','global',NULL,NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (7,'session_transcripts_fts','["agent_alpha","global","project_1",null,null,[],0]','agent_alpha','global','project_1',NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (8,'memory_artifacts_fts','["agent_alpha","global",null,null,null,[],0]','agent_alpha','global',NULL,NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (9,'memories_fts','["agent_beta","global","project_2",null,null,[],0]','agent_beta','global','project_2',NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (10,'entities_fts','["agent_beta","global",null,null,null,[],0]','agent_beta','global',NULL,NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (11,'session_transcripts_fts','["agent_beta","global","project_2",null,null,[],0]','agent_beta','global','project_2',NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (12,'memory_artifacts_fts','["agent_beta","global",null,null,null,[],0]','agent_beta','global',NULL,NULL,NULL,'[]',1);
INSERT INTO "fts_shard_pending" ("rowid","base","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs","dirty_count") VALUES (13,'memories_fts','["agent_alpha","private","project_1",1,1,[],0]','agent_alpha','private','project_1',1,1,'[]',1);
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('entities_fts',1,'["default","global",null,null,null,[],0]','default','global',NULL,NULL,NULL,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('entities_fts',2,'["agent_alpha","global",null,null,null,[],0]','agent_alpha','global',NULL,NULL,NULL,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('entities_fts',3,'["agent_beta","global",null,null,null,[],0]','agent_beta','global',NULL,NULL,NULL,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('memories_fts',1,'["default","global","project_0",null,null,[],0]','default','global','project_0',NULL,NULL,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('memories_fts',2,'["agent_alpha","private","project_1",1,1,[],0]','agent_alpha','private','project_1',1,1,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('memories_fts',2,'["agent_alpha","private","project_1",null,null,[],0]','agent_alpha','private','project_1',NULL,NULL,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('memories_fts',3,'["agent_beta","global","project_2",null,null,[],0]','agent_beta','global','project_2',NULL,NULL,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('memory_artifacts_fts',1,'["default","global",null,null,null,[],0]','default','global',NULL,NULL,NULL,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('memory_artifacts_fts',2,'["agent_alpha","global",null,null,null,[],0]','agent_alpha','global',NULL,NULL,NULL,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('memory_artifacts_fts',3,'["agent_beta","global",null,null,null,[],0]','agent_beta','global',NULL,NULL,NULL,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('session_transcripts_fts',1,'["default","global","project_0",null,null,[],0]','default','global','project_0',NULL,NULL,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('session_transcripts_fts',2,'["agent_alpha","global","project_1",null,null,[],0]','agent_alpha','global','project_1',NULL,NULL,'[]');
INSERT INTO "fts_shard_pending_rows" ("base","rowid","fingerprint","agent_id","visibility","project","compartment_id","embedding_compartment_id","in_flight_jobs") VALUES ('session_transcripts_fts',3,'["agent_beta","global","project_2",null,null,[],0]','agent_beta','global','project_2',NULL,NULL,'[]');
DELETE FROM sqlite_sequence;
INSERT INTO sqlite_sequence VALUES ('compartments',1);
INSERT INTO sqlite_sequence VALUES ('embedding_index_failures',0);
INSERT INTO sqlite_sequence VALUES ('schema_migrations_audit',195);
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
CREATE INDEX idx_relations_composite ON relations(source_entity_id, relation_type);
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
CREATE INDEX idx_entity_communities_agent ON entity_communities(agent_id);
CREATE INDEX idx_hints_memory ON memory_hints(memory_id);
CREATE INDEX idx_hints_agent ON memory_hints(agent_id);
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
CREATE INDEX idx_skill_inv_name ON skill_invocations(skill_name, created_at);
CREATE INDEX idx_skill_inv_agent ON skill_invocations(agent_id, created_at);
CREATE INDEX idx_task_scope_hints_agent
			ON task_scope_hints(agent_id, updated_at);
CREATE INDEX idx_dreaming_passes_agent
		ON dreaming_passes (agent_id, created_at DESC);
CREATE INDEX idx_entity_attributes_claim_key
			ON entity_attributes(agent_id, aspect_id, claim_key, status)
			WHERE claim_key IS NOT NULL;
CREATE INDEX idx_entity_attributes_group_key
			ON entity_attributes(agent_id, aspect_id, group_key, status)
			WHERE group_key IS NOT NULL;
CREATE INDEX idx_entity_attributes_group_claim
			ON entity_attributes(agent_id, aspect_id, group_key, claim_key, status)
			WHERE claim_key IS NOT NULL;
CREATE INDEX idx_memory_artifacts_agent_deleted
			ON memory_artifacts(agent_id, is_deleted, deleted_at)
	;
CREATE INDEX idx_entity_communities_source ON entity_communities(agent_id, source_id, source_path);
CREATE INDEX idx_entity_attributes_source ON entity_attributes(agent_id, source_id, source_path);
CREATE INDEX idx_entity_dependencies_source_origin ON entity_dependencies(agent_id, source_id, source_path);
CREATE INDEX idx_memory_search_telemetry_agent_time
			ON memory_search_telemetry(agent_id, created_at DESC);
CREATE INDEX idx_memory_search_telemetry_session
			ON memory_search_telemetry(session_key) WHERE session_key IS NOT NULL;
CREATE INDEX idx_memory_search_telemetry_route_time
			ON memory_search_telemetry(route, created_at DESC);
CREATE INDEX idx_memory_search_telemetry_no_hits
			ON memory_search_telemetry(no_hits, created_at DESC);
CREATE INDEX idx_ontology_proposals_agent_status
			ON ontology_proposals(agent_id, status, updated_at DESC);
CREATE INDEX idx_ontology_proposals_agent_operation
			ON ontology_proposals(agent_id, operation, updated_at DESC);
CREATE INDEX idx_ontology_proposals_source
			ON ontology_proposals(agent_id, source_kind, source_id);
CREATE INDEX idx_entity_attributes_proposal ON entity_attributes(agent_id, proposal_id);
CREATE INDEX idx_entity_dependencies_proposal ON entity_dependencies(agent_id, proposal_id);
CREATE INDEX idx_daily_reflections_agent_created
			ON daily_reflections(agent_id, created_at DESC);
CREATE INDEX idx_daily_reflections_agent_date
			ON daily_reflections(agent_id, date, created_at DESC);
CREATE UNIQUE INDEX idx_daily_reflections_agent_content_key
			ON daily_reflections(agent_id, date, content_key)
			WHERE content_key IS NOT NULL;
CREATE INDEX idx_entity_attributes_version_root
			ON entity_attributes(agent_id, version_root_id, version DESC);
CREATE INDEX idx_entity_attributes_claim_version
			ON entity_attributes(agent_id, aspect_id, group_key, claim_key, version DESC);
CREATE INDEX idx_entity_dependencies_status
			ON entity_dependencies(agent_id, status, updated_at DESC);
CREATE INDEX idx_epistemic_assertions_agent_entity
			ON epistemic_assertions(agent_id, subject_entity_id, status, asserted_at DESC);
CREATE INDEX idx_epistemic_assertions_agent_speaker
			ON epistemic_assertions(agent_id, speaker, asserted_at DESC);
CREATE INDEX idx_epistemic_assertions_agent_predicate
			ON epistemic_assertions(agent_id, predicate, status, asserted_at DESC);
CREATE INDEX idx_epistemic_assertions_agent_source
			ON epistemic_assertions(agent_id, source_kind, source_id);
CREATE INDEX idx_epistemic_assertions_claim
			ON epistemic_assertions(agent_id, claim_attribute_id);
CREATE INDEX idx_session_context_epochs_created
			ON session_context_epochs(agent_id, created_at DESC);
CREATE INDEX idx_session_recall_events_session
			ON session_recall_events(session_key, agent_id, context_epoch, created_at DESC);
CREATE INDEX idx_session_recall_events_item
			ON session_recall_events(item_kind, item_id, created_at DESC);
CREATE INDEX idx_aggregate_memory_sources_agent
			ON aggregate_memory_sources(agent_id, aggregate_memory_id);
CREATE INDEX idx_memory_artifacts_agent_source
			ON memory_artifacts(agent_id, source_id, source_external_id);
CREATE INDEX idx_memory_artifacts_agent_source_root
			ON memory_artifacts(agent_id, source_id, source_root);
CREATE INDEX idx_temporal_edges_agent_facet_range
			ON temporal_edges(agent_id, facet, start_at, end_at);
CREATE INDEX idx_temporal_edges_agent_subject
			ON temporal_edges(agent_id, subject_type, subject_id);
CREATE INDEX idx_entity_aliases_entity
			ON entity_aliases(agent_id, entity_id, status);
CREATE INDEX idx_entity_aliases_lookup
			ON entity_aliases(agent_id, canonical_alias, status);
CREATE INDEX idx_api_keys_prefix
			ON api_keys(prefix);
CREATE INDEX idx_api_keys_active
			ON api_keys(revoked_at, expires_at);
CREATE INDEX idx_api_keys_connector
			ON api_keys(connector, harness);
CREATE INDEX idx_transcript_capture_jobs_status
			ON transcript_capture_jobs(status, created_at);
CREATE INDEX idx_transcript_capture_jobs_agent_session
			ON transcript_capture_jobs(agent_id, session_key, created_at);
CREATE INDEX idx_documents_agent_project ON documents(agent_id, project);
CREATE INDEX idx_documents_source_scope ON documents(source_url, agent_id, project);
CREATE INDEX idx_aggregate_evidence_sources_agent
			ON aggregate_evidence_sources(agent_id, aggregate_memory_id);
CREATE INDEX idx_aggregate_evidence_sources_source
			ON aggregate_evidence_sources(source_kind, source_id);
CREATE UNIQUE INDEX idx_skill_inv_dedupe
		ON skill_invocations(agent_id, harness, session_id, tool_use_id)
		WHERE harness IS NOT NULL AND session_id IS NOT NULL AND tool_use_id IS NOT NULL
	;
CREATE INDEX idx_skill_inv_harness ON skill_invocations(harness, created_at);
CREATE INDEX idx_memories_superseded_by ON memories(superseded_by);
CREATE INDEX idx_memories_active_supersession ON memories(is_deleted, superseded_by);
CREATE INDEX idx_legacy_markdown_chunks_memory_id
			ON legacy_markdown_chunks(memory_id);
CREATE INDEX idx_summary_jobs_agent_session_content_hash
		ON summary_jobs(agent_id, session_key, content_hash)
	;
CREATE INDEX idx_summary_jobs_boundary_reason
		ON summary_jobs(agent_id, session_key, boundary_reason)
	;
CREATE INDEX idx_transcript_capture_jobs_agent_session_id
			ON transcript_capture_jobs(agent_id, session_id, status);
CREATE INDEX idx_job_cancellations_source
			 ON job_cancellations(source_table, source_id);
CREATE INDEX idx_job_cancellations_created_at
			 ON job_cancellations(created_at);
CREATE INDEX idx_job_archive_source
			 ON job_archive(source_table, source_id);
CREATE INDEX idx_job_archive_archived_at
			 ON job_archive(archived_at);
CREATE INDEX idx_dreaming_tool_calls_pass
			ON dreaming_tool_calls (agent_id, pass_id, sequence ASC);
CREATE INDEX idx_derived_memory_sources_derived
			ON derived_memory_sources(agent_id, derived_memory_id);
CREATE INDEX idx_derived_memory_sources_source
			ON derived_memory_sources(agent_id, source_kind, source_id);
CREATE INDEX idx_memories_stale_derived
			ON memories(agent_id, stale_at)
			WHERE stale_at IS NOT NULL AND is_deleted = 0
		;
CREATE INDEX idx_memories_review_after ON memories(review_after);
CREATE INDEX idx_memory_entity_mentions_entity_memory
			ON memory_entity_mentions(entity_id, memory_id);
CREATE INDEX idx_telemetry_events_queue
			ON telemetry_events(source, sent_to_posthog, claimed_at, timestamp);
CREATE INDEX idx_session_claims_expiry
			ON session_claims(state, expires_at);
CREATE INDEX idx_session_claims_agent
			ON session_claims(agent_id, state, expires_at);
CREATE INDEX idx_entity_attributes_memory_agent_status
			ON entity_attributes(memory_id, agent_id, status, importance);
CREATE INDEX idx_cross_agent_messages_agent
			ON cross_agent_messages(to_agent_id, expires_at, created_at, id);
CREATE INDEX idx_cross_agent_messages_session
			ON cross_agent_messages(to_session_key, expires_at, created_at, id);
CREATE INDEX idx_cross_agent_messages_session_agent
			ON cross_agent_messages(to_session_agent_id, expires_at, created_at, id);
CREATE INDEX idx_cross_agent_messages_broadcast
			ON cross_agent_messages(broadcast, expires_at, created_at, id);
CREATE INDEX idx_cross_agent_messages_sender
			ON cross_agent_messages(from_agent_id, expires_at, created_at, id);
CREATE INDEX idx_cross_agent_receipts_agent
			ON cross_agent_message_receipts(agent_id, acknowledged_at, message_id);
CREATE INDEX idx_cross_agent_messages_delivery_reconciliation
			ON cross_agent_messages(delivery_path, delivery_state, delivery_lease_expires_at, delivery_updated_at);
CREATE INDEX idx_st_agent_completed
			ON session_transcripts(agent_id, completed_at, updated_at);
CREATE INDEX idx_st_agent_hash
			ON session_transcripts(agent_id, content_hash);
CREATE INDEX idx_memory_jobs_pressure_status
			ON memory_jobs(status)
			WHERE status IN ('pending', 'leased') AND job_type <> 'extract';
CREATE INDEX idx_memory_jobs_pressure_created_at
			ON memory_jobs(created_at)
			WHERE status IN ('pending', 'leased') AND job_type <> 'extract';
CREATE INDEX idx_summary_jobs_pressure_status
			ON summary_jobs(status)
			WHERE status IN ('pending', 'leased');
CREATE INDEX idx_summary_jobs_pressure_created_at
			ON summary_jobs(created_at)
			WHERE status IN ('pending', 'leased');
CREATE INDEX idx_source_lifecycle_state_ready
			ON source_lifecycle_state(agent_id, source_class, first_searchable_at, first_recall_at);
CREATE INDEX idx_imported_source_lifecycle_agent
			ON imported_source_lifecycle(agent_id, status, updated_at DESC);
CREATE INDEX idx_ontology_contradictions_agent_status
			ON ontology_contradictions(agent_id, status, updated_at DESC);
CREATE INDEX idx_ontology_contradictions_agent_slot
			ON ontology_contradictions(agent_id, entity_id, aspect_id, group_key, claim_key, status);
CREATE INDEX idx_ontology_contradictions_attributes
			ON ontology_contradictions(agent_id, left_attribute_id, right_attribute_id);
CREATE INDEX idx_ontology_contradictions_sources
			ON ontology_contradictions(agent_id, left_source_id, right_source_id);
CREATE INDEX idx_memory_jobs_diagnostics_status_created_at
			ON memory_jobs(status, created_at)
			WHERE job_type <> 'extract';
CREATE INDEX idx_memory_jobs_diagnostics_error_updated_at
			ON memory_jobs(updated_at DESC)
			WHERE status IN ('pending', 'leased', 'dead')
			  AND job_type <> 'extract'
			  AND error IS NOT NULL;
CREATE INDEX idx_embedding_repair_backoff_retry
			ON embedding_repair_backoff(model, retry_at);
CREATE TRIGGER embedding_repair_backoff_memory_deleted
		AFTER DELETE ON memories BEGIN
			DELETE FROM embedding_repair_backoff WHERE memory_id = OLD.id;
		END;
CREATE TRIGGER embedding_repair_backoff_content_hash_changed
		AFTER UPDATE OF content_hash ON memories
		WHEN OLD.content_hash IS NOT NEW.content_hash BEGIN
			DELETE FROM embedding_repair_backoff
			 WHERE memory_id = OLD.id AND content_hash IS NOT NEW.content_hash;
		END;
CREATE INDEX idx_epistemic_assertions_observer_entity
			ON epistemic_assertions(agent_id, subject_entity_id, status, asserted_at DESC, created_at DESC);
CREATE INDEX idx_transcript_capture_jobs_agent_status_created_at
			ON transcript_capture_jobs(agent_id, status, created_at);
CREATE INDEX idx_transcript_capture_jobs_error_updated_at
			ON transcript_capture_jobs(agent_id, updated_at DESC)
			WHERE error IS NOT NULL;
CREATE INDEX idx_memories_dup_counts_active
			ON memories_duplicate_hash_counts(dup_count)
			WHERE dup_count > 1;
CREATE INDEX idx_memories_active_hash_diagnostics
			ON memories(content_hash)
			WHERE is_deleted = 0
			  AND content_hash IS NOT NULL
			  AND pinned = 0
			  AND manual_override = 0;
CREATE TRIGGER transcript_capture_status_ai
		AFTER INSERT ON transcript_capture_jobs
		BEGIN
			INSERT INTO transcript_capture_status (agent_id)
			VALUES (NEW.agent_id)
			ON CONFLICT(agent_id) DO NOTHING;

			UPDATE transcript_capture_status
			 SET pending = pending + (NEW.status = 'pending'),
			     processing = processing + (NEW.status = 'processing'),
			     completed = completed + (NEW.status = 'completed'),
			     failed = failed + (NEW.status = 'failed'),
			     dead = dead + (NEW.status = 'dead')
			 WHERE agent_id = NEW.agent_id;

			UPDATE transcript_capture_status
			 SET oldest_pending_at = (
			     SELECT MIN(created_at) FROM transcript_capture_jobs
			     WHERE agent_id = NEW.agent_id AND status = 'pending'
			 )
			 WHERE agent_id = NEW.agent_id;

			UPDATE transcript_capture_status
			 SET last_error = (
			     SELECT error FROM transcript_capture_jobs
			     WHERE agent_id = NEW.agent_id AND error IS NOT NULL
			     ORDER BY updated_at DESC LIMIT 1
			 ),
			     last_error_at = (
			     SELECT updated_at FROM transcript_capture_jobs
			     WHERE agent_id = NEW.agent_id AND error IS NOT NULL
			     ORDER BY updated_at DESC LIMIT 1
			 )
			 WHERE agent_id = NEW.agent_id
			   AND NEW.error IS NOT NULL;
		END;
CREATE TRIGGER transcript_capture_status_au
		AFTER UPDATE OF status, error, updated_at, created_at ON transcript_capture_jobs
		BEGIN
			UPDATE transcript_capture_status
			 SET pending = pending + (NEW.status = 'pending') - (OLD.status = 'pending'),
			     processing = processing + (NEW.status = 'processing') - (OLD.status = 'processing'),
			     completed = completed + (NEW.status = 'completed') - (OLD.status = 'completed'),
			     failed = failed + (NEW.status = 'failed') - (OLD.status = 'failed'),
			     dead = dead + (NEW.status = 'dead') - (OLD.status = 'dead')
			 WHERE agent_id = NEW.agent_id;

			UPDATE transcript_capture_status
			 SET oldest_pending_at = (
			     SELECT MIN(created_at) FROM transcript_capture_jobs
			     WHERE agent_id = NEW.agent_id AND status = 'pending'
			 )
			 WHERE agent_id = NEW.agent_id;

			UPDATE transcript_capture_status
			 SET last_error = (
			     SELECT error FROM transcript_capture_jobs
			     WHERE agent_id = NEW.agent_id AND error IS NOT NULL
			     ORDER BY updated_at DESC LIMIT 1
			 ),
			     last_error_at = (
			     SELECT updated_at FROM transcript_capture_jobs
			     WHERE agent_id = NEW.agent_id AND error IS NOT NULL
			     ORDER BY updated_at DESC LIMIT 1
			 )
			 WHERE agent_id = NEW.agent_id
			   AND (NEW.error IS NOT NULL OR OLD.error IS NOT NULL);
		END;
CREATE TRIGGER transcript_capture_status_ad
		AFTER DELETE ON transcript_capture_jobs
		BEGIN
			UPDATE transcript_capture_status
			 SET pending = pending - (OLD.status = 'pending'),
			     processing = processing - (OLD.status = 'processing'),
			     completed = completed - (OLD.status = 'completed'),
			     failed = failed - (OLD.status = 'failed'),
			     dead = dead - (OLD.status = 'dead')
			 WHERE agent_id = OLD.agent_id;

			UPDATE transcript_capture_status
			 SET oldest_pending_at = (
			     SELECT MIN(created_at) FROM transcript_capture_jobs
			     WHERE agent_id = OLD.agent_id AND status = 'pending'
			 )
			 WHERE agent_id = OLD.agent_id;

			UPDATE transcript_capture_status
			 SET last_error = (
			     SELECT error FROM transcript_capture_jobs
			     WHERE agent_id = OLD.agent_id AND error IS NOT NULL
			     ORDER BY updated_at DESC LIMIT 1
			 ),
			     last_error_at = (
			     SELECT updated_at FROM transcript_capture_jobs
			     WHERE agent_id = OLD.agent_id AND error IS NOT NULL
			     ORDER BY updated_at DESC LIMIT 1
			 )
			 WHERE agent_id = OLD.agent_id
			   AND OLD.error IS NOT NULL;
		END;
CREATE TRIGGER memories_dup_projection_ai
		AFTER INSERT ON memories
		BEGIN
			UPDATE memories_diagnostics_state
			 SET total_active = total_active + CASE WHEN NEW.is_deleted = 0 THEN 1 ELSE 0 END,
			     exact_duplicates = exact_duplicates + CASE
			       WHEN NEW.is_deleted = 0 AND NEW.content_hash IS NOT NULL
			        AND NEW.pinned = 0 AND NEW.manual_override = 0
			        AND COALESCE((SELECT dup_count FROM memories_duplicate_hash_counts WHERE content_hash = NEW.content_hash), 0) >= 1
			       THEN 1 ELSE 0 END,
			     exact_clusters = exact_clusters + CASE
			       WHEN NEW.is_deleted = 0 AND NEW.content_hash IS NOT NULL
			        AND NEW.pinned = 0 AND NEW.manual_override = 0
			        AND COALESCE((SELECT dup_count FROM memories_duplicate_hash_counts WHERE content_hash = NEW.content_hash), 0) = 1
			       THEN 1 ELSE 0 END
			 WHERE id = 1;

			INSERT INTO memories_duplicate_hash_counts (content_hash, dup_count)
			 SELECT NEW.content_hash, 1
			 WHERE NEW.is_deleted = 0
			   AND NEW.content_hash IS NOT NULL
			   AND NEW.pinned = 0
			   AND NEW.manual_override = 0
			 ON CONFLICT(content_hash) DO UPDATE SET dup_count = dup_count + 1;
		END;
CREATE TRIGGER memories_dup_projection_au
		AFTER UPDATE OF is_deleted, content_hash, pinned, manual_override ON memories
		BEGIN
			UPDATE memories_diagnostics_state
			 SET total_active = total_active
			       + CASE WHEN NEW.is_deleted = 0 THEN 1 ELSE 0 END
			       - CASE WHEN OLD.is_deleted = 0 THEN 1 ELSE 0 END,
			     exact_duplicates = exact_duplicates - CASE
			       WHEN OLD.is_deleted = 0 AND OLD.content_hash IS NOT NULL
			        AND OLD.pinned = 0 AND OLD.manual_override = 0
			        AND COALESCE((SELECT dup_count FROM memories_duplicate_hash_counts WHERE content_hash = OLD.content_hash), 0) > 1
			       THEN 1 ELSE 0 END,
			     exact_clusters = exact_clusters - CASE
			       WHEN OLD.is_deleted = 0 AND OLD.content_hash IS NOT NULL
			        AND OLD.pinned = 0 AND OLD.manual_override = 0
			        AND COALESCE((SELECT dup_count FROM memories_duplicate_hash_counts WHERE content_hash = OLD.content_hash), 0) = 2
			       THEN 1 ELSE 0 END
			 WHERE id = 1;

			UPDATE memories_duplicate_hash_counts
			 SET dup_count = dup_count - 1
			 WHERE OLD.is_deleted = 0
			   AND OLD.content_hash IS NOT NULL
			   AND OLD.pinned = 0
			   AND OLD.manual_override = 0
			   AND content_hash = OLD.content_hash;

			DELETE FROM memories_duplicate_hash_counts
			 WHERE content_hash = OLD.content_hash
			   AND dup_count <= 0;

			UPDATE memories_diagnostics_state
			 SET exact_duplicates = exact_duplicates + CASE
			       WHEN NEW.is_deleted = 0 AND NEW.content_hash IS NOT NULL
			        AND NEW.pinned = 0 AND NEW.manual_override = 0
			        AND COALESCE((SELECT dup_count FROM memories_duplicate_hash_counts WHERE content_hash = NEW.content_hash), 0) >= 1
			       THEN 1 ELSE 0 END,
			     exact_clusters = exact_clusters + CASE
			       WHEN NEW.is_deleted = 0 AND NEW.content_hash IS NOT NULL
			        AND NEW.pinned = 0 AND NEW.manual_override = 0
			        AND COALESCE((SELECT dup_count FROM memories_duplicate_hash_counts WHERE content_hash = NEW.content_hash), 0) = 1
			       THEN 1 ELSE 0 END
			 WHERE id = 1;

			INSERT INTO memories_duplicate_hash_counts (content_hash, dup_count)
			 SELECT NEW.content_hash, 1
			 WHERE NEW.is_deleted = 0
			   AND NEW.content_hash IS NOT NULL
			   AND NEW.pinned = 0
			   AND NEW.manual_override = 0
			 ON CONFLICT(content_hash) DO UPDATE SET dup_count = dup_count + 1;
		END;
CREATE TRIGGER memories_dup_projection_ad
		AFTER DELETE ON memories
		BEGIN
			UPDATE memories_diagnostics_state
			 SET total_active = total_active - CASE WHEN OLD.is_deleted = 0 THEN 1 ELSE 0 END,
			     exact_duplicates = exact_duplicates - CASE
			       WHEN OLD.is_deleted = 0 AND OLD.content_hash IS NOT NULL
			        AND OLD.pinned = 0 AND OLD.manual_override = 0
			        AND COALESCE((SELECT dup_count FROM memories_duplicate_hash_counts WHERE content_hash = OLD.content_hash), 0) > 1
			       THEN 1 ELSE 0 END,
			     exact_clusters = exact_clusters - CASE
			       WHEN OLD.is_deleted = 0 AND OLD.content_hash IS NOT NULL
			        AND OLD.pinned = 0 AND OLD.manual_override = 0
			        AND COALESCE((SELECT dup_count FROM memories_duplicate_hash_counts WHERE content_hash = OLD.content_hash), 0) = 2
			       THEN 1 ELSE 0 END
			 WHERE id = 1;

			UPDATE memories_duplicate_hash_counts
			 SET dup_count = dup_count - 1
			 WHERE OLD.is_deleted = 0
			   AND OLD.content_hash IS NOT NULL
			   AND OLD.pinned = 0
			   AND OLD.manual_override = 0
			   AND content_hash = OLD.content_hash;

			DELETE FROM memories_duplicate_hash_counts
			 WHERE content_hash = OLD.content_hash
			   AND dup_count <= 0;
		END;
CREATE INDEX idx_native_source_sync_state_status
			ON native_source_sync_state(agent_id, status);
CREATE INDEX idx_source_import_jobs_agent_state ON source_import_jobs(agent_id, state);
CREATE INDEX idx_source_import_files_job_state ON source_import_files(job_id, state);
CREATE INDEX idx_source_import_records_job_status ON source_import_records(job_id, status);
CREATE INDEX idx_source_import_records_source_status ON source_import_records(agent_id, source_id, status);
CREATE INDEX idx_source_import_attempts_record ON source_import_record_attempts(agent_id, record_id, created_at);
CREATE INDEX idx_session_transcripts_agent_source ON session_transcripts(agent_id, source_id);
CREATE INDEX idx_memory_md_heads_content_hash ON memory_md_heads(content_hash);
CREATE TRIGGER agents_head_freshness_ad
  AFTER DELETE ON agents
  BEGIN
   UPDATE memory_md_heads SET revision = revision + 1, is_current = 0
   WHERE agent_id = OLD.id OR agent_id IN (SELECT id FROM agents WHERE read_policy='group' AND policy_group=OLD.policy_group);
  END;
CREATE TRIGGER agents_head_freshness_au
		AFTER UPDATE OF read_policy, policy_group ON agents
		WHEN OLD.read_policy IS NOT NEW.read_policy OR OLD.policy_group IS NOT NEW.policy_group
		BEGIN
			UPDATE memory_md_heads SET revision = revision + 1, is_current = 0
			WHERE agent_id IN (OLD.id, NEW.id)
			   OR agent_id IN (SELECT id FROM agents WHERE read_policy = 'shared')
			   OR agent_id IN (SELECT id FROM agents WHERE read_policy = 'group' AND policy_group IN (OLD.policy_group, NEW.policy_group));
		END;
CREATE TRIGGER memory_artifact_tombstones_head_freshness_ai
			AFTER INSERT ON memory_artifact_tombstones
			BEGIN
				UPDATE memory_md_heads SET revision = revision + 1, is_current = 0 WHERE agent_id = NEW.agent_id;
			END;
CREATE TRIGGER memory_artifact_tombstones_head_freshness_au
			AFTER UPDATE OF agent_id ON memory_artifact_tombstones
			WHEN OLD.agent_id IS NOT NEW.agent_id
			BEGIN
				UPDATE memory_md_heads SET revision = revision + 1, is_current = 0
				WHERE agent_id IN (OLD.agent_id, NEW.agent_id);
			END;
CREATE TRIGGER memory_artifact_tombstones_head_freshness_ad
			AFTER DELETE ON memory_artifact_tombstones
			BEGIN
				UPDATE memory_md_heads SET revision = revision + 1, is_current = 0 WHERE agent_id = OLD.agent_id;
			END;
CREATE TRIGGER imported_source_lifecycle_head_freshness_ai
			AFTER INSERT ON imported_source_lifecycle WHEN NEW.status = 'unsupported'
			BEGIN
				UPDATE memory_md_heads SET revision = revision + 1, is_current = 0 WHERE agent_id = NEW.agent_id;
			END;
CREATE TRIGGER imported_source_lifecycle_head_freshness_au
			AFTER UPDATE OF agent_id, status ON imported_source_lifecycle
			WHEN (OLD.agent_id IS NOT NEW.agent_id OR OLD.status IS NOT NEW.status) AND NEW.status = 'unsupported'
			BEGIN
				UPDATE memory_md_heads SET revision = revision + 1, is_current = 0
				WHERE agent_id IN (OLD.agent_id, NEW.agent_id);
			END;
CREATE TRIGGER imported_source_lifecycle_head_freshness_ad
			AFTER DELETE ON imported_source_lifecycle
			BEGIN
				UPDATE memory_md_heads SET revision = revision + 1, is_current = 0 WHERE agent_id = OLD.agent_id;
			END;
CREATE TRIGGER source_import_capacity_update AFTER UPDATE OF reserved_bytes ON source_import_files
		BEGIN UPDATE source_import_capacity SET reserved_bytes = reserved_bytes - OLD.reserved_bytes + NEW.reserved_bytes WHERE id = 1; END;
CREATE TRIGGER source_import_capacity_delete AFTER DELETE ON source_import_files
		BEGIN UPDATE source_import_capacity SET reserved_bytes = reserved_bytes - OLD.reserved_bytes WHERE id = 1; END;
CREATE INDEX idx_source_import_files_storage ON source_import_files(agent_id, storage_state, id);
CREATE INDEX idx_source_import_cleanup ON source_import_jobs(agent_id,id) WHERE cleanup_state = 'pending';
CREATE INDEX idx_source_import_records_file_pending ON source_import_records(agent_id, file_id, status, ordinal);
CREATE INDEX idx_source_import_records_agent_cursor ON source_import_records(agent_id,id);
CREATE INDEX idx_source_import_records_job_cursor ON source_import_records(job_id,agent_id,status,id);
CREATE INDEX idx_source_import_files_agent_cursor ON source_import_files(agent_id,id);
CREATE INDEX idx_session_transcripts_export ON session_transcripts(agent_id,created_at,session_key);
CREATE INDEX idx_memory_artifacts_agent_sha ON memory_artifacts(agent_id, source_sha256, COALESCE(source_id, ''), COALESCE(is_deleted, 0), captured_at DESC, source_path)
	;
CREATE INDEX idx_vector_repair_checkpoints_status
			ON vector_repair_checkpoints(status, updated_at);
CREATE INDEX idx_transcript_capture_jobs_source_identity
			ON transcript_capture_jobs(agent_id, source_identity, status);
CREATE INDEX idx_transcript_capture_jobs_source_digest
			ON transcript_capture_jobs(agent_id, source_sha256);
CREATE INDEX idx_source_sync_failures_active
		ON source_sync_failures(agent_id, source_key, phase, item_path)
		WHERE resolved_at IS NULL;
CREATE INDEX idx_embedding_repair_checkpoints_status
			ON embedding_repair_checkpoints(status, updated_at);
CREATE INDEX idx_memories_agent_kind
		ON memories(agent_id, memory_kind);
CREATE UNIQUE INDEX uq_import_admission_scope_key ON import_admission_ledger(key, agent_id, workspace_id);
CREATE INDEX idx_import_admission_status ON import_admission_ledger(agent_id, workspace_id, status, updated_at);
CREATE INDEX idx_import_admission_events_key ON import_admission_events(admission_key, agent_id, workspace_id, id);
CREATE TRIGGER trg_skill_meta_prune_scan_insert
		AFTER INSERT ON skill_meta
		BEGIN
			UPDATE generic_entity_prune_scan_state SET generation = generation + 1 WHERE id = 1;
		END;
CREATE TRIGGER trg_skill_meta_prune_scan_update
		AFTER UPDATE OF entity_id ON skill_meta
		BEGIN
			UPDATE generic_entity_prune_scan_state SET generation = generation + 1 WHERE id = 1;
		END;
CREATE TRIGGER trg_skill_meta_prune_scan_delete
		AFTER DELETE ON skill_meta
		BEGIN
			UPDATE generic_entity_prune_scan_state SET generation = generation + 1 WHERE id = 1;
		END;
CREATE INDEX idx_cross_agent_message_wakes_session
			ON cross_agent_message_wakes(session_key, woken_at);
CREATE INDEX idx_board_threads_topic_activity
			ON board_threads(topic_slug, last_post_at DESC, id);
CREATE INDEX idx_board_threads_activity
			ON board_threads(last_post_at DESC, id);
CREATE INDEX idx_board_threads_author
			ON board_threads(author_agent_id, author_session_key);
CREATE INDEX idx_board_thread_tags_tag
			ON board_thread_tags(tag, thread_id);
CREATE INDEX idx_board_reads_thread
			ON board_reads(thread_id);
CREATE UNIQUE INDEX idx_board_posts_seq
			ON board_posts(seq);
CREATE INDEX idx_board_posts_thread
			ON board_posts(thread_id, seq);
CREATE INDEX idx_board_posts_author
			ON board_posts(author_agent_id, author_session_key, thread_id);
CREATE INDEX idx_board_posts_unprojected
			ON board_posts(created_at, id) WHERE projected_at IS NULL;
CREATE INDEX idx_board_notices_thread
			ON board_notices(thread_id);
CREATE INDEX idx_memory_artifacts_native_paths
			ON memory_artifacts(agent_id, harness, source_kind, source_id, source_path, is_deleted)
			WHERE is_deleted = 0 AND harness IS NOT NULL
	;
CREATE INDEX idx_session_delete_files_pending ON session_transcript_delete_files(path) WHERE done = 0 AND checkpoint IS NOT NULL;
CREATE INDEX idx_import_records_session_delete ON source_import_records(agent_id,canonical_key,redacted_bytes);
CREATE INDEX idx_memories_session_delete_source ON memories(agent_id,source_id);
CREATE INDEX idx_capture_jobs_session_delete ON transcript_capture_jobs(agent_id,session_key);
CREATE INDEX idx_session_delete_source_lookup
			ON session_transcript_deleted_sources(agent_id, kind, id, outcome);
CREATE INDEX idx_audit_at ON audit_events (at);
CREATE INDEX idx_audit_actor ON audit_events (actor_user_id, at);
CREATE INDEX idx_audit_action ON audit_events (action, at);
CREATE INDEX idx_audit_target ON audit_events (target_kind,target_id);
CREATE INDEX idx_memories_author_user_id ON memories(author_user_id);
CREATE INDEX idx_documents_author_user_id ON documents(author_user_id);
CREATE INDEX idx_memory_artifacts_author_user_id ON memory_artifacts(author_user_id);
CREATE INDEX idx_session_summaries_author_user_id ON session_summaries(author_user_id);
CREATE INDEX idx_session_transcripts_speaker_user_id ON session_transcripts(speaker_user_id);
CREATE INDEX idx_agents_kind_user ON agents(kind,owner_user_id);
CREATE INDEX idx_agents_kind_group ON agents(kind,owner_group_id);
CREATE INDEX idx_device_authorizations_status_expiry ON device_authorizations(status,expires_at);
CREATE INDEX idx_classification_assignments_agent ON classification_assignments(agent_id,target_kind,target_id);
CREATE INDEX idx_memories_compartment ON memories(agent_id,compartment_id);
CREATE INDEX idx_memory_hints_compartment ON memory_hints(agent_id,compartment_id);
CREATE INDEX idx_memory_artifacts_compartment ON memory_artifacts(agent_id,compartment_id);
CREATE INDEX idx_session_transcripts_compartment ON session_transcripts(agent_id,compartment_id);
CREATE INDEX idx_session_summaries_compartment ON session_summaries(agent_id,compartment_id);
CREATE INDEX idx_session_checkpoints_compartment ON session_checkpoints(agent_id,compartment_id);
CREATE INDEX idx_documents_compartment ON documents(agent_id,compartment_id);
CREATE INDEX idx_entity_attributes_compartment ON entity_attributes(agent_id,compartment_id);
CREATE INDEX idx_entity_dependencies_compartment ON entity_dependencies(agent_id,compartment_id);
CREATE INDEX idx_epistemic_assertions_compartment ON epistemic_assertions(agent_id,compartment_id);
CREATE INDEX idx_ontology_proposals_compartment ON ontology_proposals(agent_id,compartment_id);
CREATE INDEX idx_ontology_contradictions_compartment ON ontology_contradictions(agent_id,compartment_id);
CREATE INDEX idx_entity_communities_compartment ON entity_communities(agent_id,compartment_id);
CREATE INDEX idx_temporal_edges_compartment ON temporal_edges(agent_id,compartment_id);
CREATE INDEX idx_daily_reflections_compartment ON daily_reflections(agent_id,compartment_id);
CREATE INDEX idx_dreaming_passes_compartment ON dreaming_passes(agent_id,compartment_id);
CREATE INDEX idx_dreaming_tool_calls_compartment ON dreaming_tool_calls(agent_id,compartment_id);
CREATE INDEX idx_memory_search_telemetry_compartment ON memory_search_telemetry(agent_id,compartment_id);
CREATE INDEX idx_session_recall_events_compartment ON session_recall_events(agent_id,compartment_id);
CREATE INDEX idx_cross_agent_messages_compartment ON cross_agent_messages(compartment_id);
CREATE TRIGGER classification_audience_classification_access_insert AFTER INSERT ON classification_audience BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER classification_audience_classification_access_update AFTER UPDATE ON classification_audience BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER classification_audience_classification_access_delete AFTER DELETE ON classification_audience BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER classification_appliers_classification_access_insert AFTER INSERT ON classification_appliers BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER classification_appliers_classification_access_update AFTER UPDATE ON classification_appliers BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER classification_appliers_classification_access_delete AFTER DELETE ON classification_appliers BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER classifications_classification_access_insert AFTER INSERT ON classifications BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER classifications_classification_access_update AFTER UPDATE ON classifications BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER classifications_classification_access_delete AFTER DELETE ON classifications BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER compartment_members_classification_access_insert AFTER INSERT ON compartment_members BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER compartment_members_classification_access_update AFTER UPDATE ON compartment_members BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER compartment_members_classification_access_delete AFTER DELETE ON compartment_members BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER group_members_classification_access_insert AFTER INSERT ON group_members BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER group_members_classification_access_update AFTER UPDATE ON group_members BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER group_members_classification_access_delete AFTER DELETE ON group_members BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER users_classification_access_insert AFTER INSERT ON users BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER users_classification_access_delete AFTER DELETE ON users BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER groups_classification_access_insert AFTER INSERT ON groups BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER groups_classification_access_update AFTER UPDATE ON groups BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER groups_classification_access_delete AFTER DELETE ON groups BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE TRIGGER users_classification_access_update AFTER UPDATE OF role,status,compliance ON users WHEN old.role IS NOT new.role OR old.status IS NOT new.status OR old.compliance IS NOT new.compliance BEGIN UPDATE classification_access_version SET version=version+1 WHERE id=1; END;
CREATE UNIQUE INDEX idx_classification_job_agent ON org_jobs(CASE WHEN json_valid(params_json) THEN json_extract(params_json,'$.target.agentId') END) WHERE status='running' AND kind IN ('classify','unclassify');
CREATE INDEX idx_session_recall_citation ON session_recall_events(agent_id,json_array(session_key,context_epoch,item_kind,item_id));
CREATE TRIGGER memories_classification_cascade AFTER DELETE ON memories BEGIN DELETE FROM classification_assignments WHERE target_kind='memory' AND target_id=old.id AND agent_id=old.agent_id;END;
CREATE TRIGGER session_transcripts_classification_cascade AFTER DELETE ON session_transcripts BEGIN DELETE FROM classification_assignments WHERE target_kind='session' AND target_id=old.session_key AND agent_id=old.agent_id;END;
CREATE INDEX idx_classification_visibility ON org_jobs(kind,status) WHERE kind='classify' AND status IN ('pending','running','failed');
CREATE TRIGGER cross_agent_messages_compartment_insert BEFORE INSERT ON cross_agent_messages BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.from_agent_id AND a.target_kind='agent' AND a.target_id IN (new.from_agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.from_agent_id AND a.target_kind='memory' AND a.target_id IN (NULL) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.from_agent_id AND a.target_kind='session' AND a.target_id IN (new.from_session_key,'session:'||new.from_session_key,CASE WHEN substr(new.from_session_key,1,8)='session:' THEN substr(new.from_session_key,9) END)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER cross_agent_messages_compartment_update BEFORE UPDATE OF compartment_id,from_agent_id,from_session_key,id ON cross_agent_messages WHEN old.compartment_id IS NOT new.compartment_id OR old.from_agent_id IS NOT new.from_agent_id OR old.from_session_key IS NOT new.from_session_key OR old.id IS NOT new.id BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.from_agent_id AND a.target_kind='agent' AND a.target_id IN (new.from_agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.from_agent_id AND a.target_kind='memory' AND a.target_id IN (NULL) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.from_agent_id AND a.target_kind='session' AND a.target_id IN (new.from_session_key,'session:'||new.from_session_key,CASE WHEN substr(new.from_session_key,1,8)='session:' THEN substr(new.from_session_key,9) END)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER memories_compartment_insert BEFORE INSERT ON memories BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (new.id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.source_id,'session:'||new.source_id,CASE WHEN substr(new.source_id,1,8)='session:' THEN substr(new.source_id,9) END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_id,':') UNION ALL SELECT pos+instr(substr(new.source_id,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_id,pos+1),':')>0) SELECT new.source_id UNION SELECT substr(new.source_id,1,pos-1) FROM positions WHERE pos>0)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER memories_compartment_update BEFORE UPDATE OF compartment_id,agent_id,source_id,source_type,id ON memories WHEN old.compartment_id IS NOT new.compartment_id OR old.agent_id IS NOT new.agent_id OR old.source_id IS NOT new.source_id OR old.source_type IS NOT new.source_type OR old.id IS NOT new.id BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (new.id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.source_id,'session:'||new.source_id,CASE WHEN substr(new.source_id,1,8)='session:' THEN substr(new.source_id,9) END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_id,':') UNION ALL SELECT pos+instr(substr(new.source_id,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_id,pos+1),':')>0) SELECT new.source_id UNION SELECT substr(new.source_id,1,pos-1) FROM positions WHERE pos>0)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER memory_artifacts_compartment_insert BEFORE INSERT ON memory_artifacts BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (NULL) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_key,'session:'||new.session_key,CASE WHEN substr(new.session_key,1,8)='session:' THEN substr(new.session_key,9) END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_id,'session:'||new.session_id,CASE WHEN substr(new.session_id,1,8)='session:' THEN substr(new.session_id,9) END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_id,':') UNION ALL SELECT pos+instr(substr(new.source_id,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_id,pos+1),':')>0) SELECT new.source_id UNION SELECT substr(new.source_id,1,pos-1) FROM positions WHERE pos>0)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER memory_artifacts_compartment_update BEFORE UPDATE OF compartment_id,agent_id,session_key,session_id,source_id ON memory_artifacts WHEN old.compartment_id IS NOT new.compartment_id OR old.agent_id IS NOT new.agent_id OR old.session_key IS NOT new.session_key OR old.session_id IS NOT new.session_id OR old.source_id IS NOT new.source_id BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (NULL) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_key,'session:'||new.session_key,CASE WHEN substr(new.session_key,1,8)='session:' THEN substr(new.session_key,9) END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_id,'session:'||new.session_id,CASE WHEN substr(new.session_id,1,8)='session:' THEN substr(new.session_id,9) END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_id,':') UNION ALL SELECT pos+instr(substr(new.source_id,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_id,pos+1),':')>0) SELECT new.source_id UNION SELECT substr(new.source_id,1,pos-1) FROM positions WHERE pos>0)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER session_transcripts_compartment_insert BEFORE INSERT ON session_transcripts BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (NULL) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_key,'session:'||new.session_key,CASE WHEN substr(new.session_key,1,8)='session:' THEN substr(new.session_key,9) END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_id,':') UNION ALL SELECT pos+instr(substr(new.source_id,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_id,pos+1),':')>0) SELECT new.source_id UNION SELECT substr(new.source_id,1,pos-1) FROM positions WHERE pos>0)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER session_transcripts_compartment_update BEFORE UPDATE OF compartment_id,agent_id,session_key,source_id ON session_transcripts WHEN old.compartment_id IS NOT new.compartment_id OR old.agent_id IS NOT new.agent_id OR old.session_key IS NOT new.session_key OR old.source_id IS NOT new.source_id BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (NULL) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_key,'session:'||new.session_key,CASE WHEN substr(new.session_key,1,8)='session:' THEN substr(new.session_key,9) END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_id,':') UNION ALL SELECT pos+instr(substr(new.source_id,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_id,pos+1),':')>0) SELECT new.source_id UNION SELECT substr(new.source_id,1,pos-1) FROM positions WHERE pos>0)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER session_summaries_compartment_insert BEFORE INSERT ON session_summaries BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (NULL) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_key,'session:'||new.session_key,CASE WHEN substr(new.session_key,1,8)='session:' THEN substr(new.session_key,9) END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_ref,':') UNION ALL SELECT pos+instr(substr(new.source_ref,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_ref,pos+1),':')>0) SELECT new.source_ref UNION SELECT substr(new.source_ref,1,pos-1) FROM positions WHERE pos>0)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER session_summaries_compartment_update BEFORE UPDATE OF compartment_id,agent_id,session_key,source_ref,source_type,id ON session_summaries WHEN old.compartment_id IS NOT new.compartment_id OR old.agent_id IS NOT new.agent_id OR old.session_key IS NOT new.session_key OR old.source_ref IS NOT new.source_ref OR old.source_type IS NOT new.source_type OR old.id IS NOT new.id BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (NULL) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_key,'session:'||new.session_key,CASE WHEN substr(new.session_key,1,8)='session:' THEN substr(new.session_key,9) END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_ref,':') UNION ALL SELECT pos+instr(substr(new.source_ref,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_ref,pos+1),':')>0) SELECT new.source_ref UNION SELECT substr(new.source_ref,1,pos-1) FROM positions WHERE pos>0)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER session_checkpoints_compartment_insert BEFORE INSERT ON session_checkpoints BEGIN SELECT RAISE(ABORT,'agent_required') WHERE new.agent_id IS NULL; SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (NULL) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_key,'session:'||new.session_key,CASE WHEN substr(new.session_key,1,8)='session:' THEN substr(new.session_key,9) END) UNION SELECT a.classification_id FROM (SELECT agent_id FROM session_transcripts WHERE session_key=new.session_key UNION SELECT agent_id FROM session_claims WHERE session_key=new.session_key) o JOIN classification_assignments a ON a.agent_id=o.agent_id AND a.target_kind='agent' AND a.target_id IN (o.agent_id) WHERE new.agent_id IS NULL UNION SELECT a.classification_id FROM (SELECT agent_id FROM session_transcripts WHERE session_key=new.session_key UNION SELECT agent_id FROM session_claims WHERE session_key=new.session_key) o JOIN classification_assignments a ON a.agent_id=o.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_key,'session:'||new.session_key,CASE WHEN substr(new.session_key,1,8)='session:' THEN substr(new.session_key,9) END) WHERE new.agent_id IS NULL UNION SELECT a.classification_id FROM session_transcripts t JOIN classification_assignments a ON a.agent_id=t.agent_id AND a.target_kind='source' AND a.target_id=t.source_id WHERE new.agent_id IS NULL AND t.session_key=new.session_key) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER session_checkpoints_compartment_update BEFORE UPDATE OF compartment_id,agent_id,session_key,id ON session_checkpoints WHEN old.compartment_id IS NOT new.compartment_id OR old.agent_id IS NOT new.agent_id OR old.session_key IS NOT new.session_key OR old.id IS NOT new.id BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (NULL) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_key,'session:'||new.session_key,CASE WHEN substr(new.session_key,1,8)='session:' THEN substr(new.session_key,9) END) UNION SELECT a.classification_id FROM (SELECT agent_id FROM session_transcripts WHERE session_key=new.session_key UNION SELECT agent_id FROM session_claims WHERE session_key=new.session_key) o JOIN classification_assignments a ON a.agent_id=o.agent_id AND a.target_kind='agent' AND a.target_id IN (o.agent_id) WHERE new.agent_id IS NULL UNION SELECT a.classification_id FROM (SELECT agent_id FROM session_transcripts WHERE session_key=new.session_key UNION SELECT agent_id FROM session_claims WHERE session_key=new.session_key) o JOIN classification_assignments a ON a.agent_id=o.agent_id AND a.target_kind='session' AND a.target_id IN (new.session_key,'session:'||new.session_key,CASE WHEN substr(new.session_key,1,8)='session:' THEN substr(new.session_key,9) END) WHERE new.agent_id IS NULL UNION SELECT a.classification_id FROM session_transcripts t JOIN classification_assignments a ON a.agent_id=t.agent_id AND a.target_kind='source' AND a.target_id=t.source_id WHERE new.agent_id IS NULL AND t.session_key=new.session_key) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER documents_compartment_insert BEFORE INSERT ON documents BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (NULL)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER documents_compartment_update BEFORE UPDATE OF compartment_id,agent_id,source_type,id ON documents WHEN old.compartment_id IS NOT new.compartment_id OR old.agent_id IS NOT new.agent_id OR old.source_type IS NOT new.source_type OR old.id IS NOT new.id BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (NULL)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER memory_hints_compartment_insert BEFORE INSERT ON memory_hints BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (new.memory_id) UNION SELECT cm.classification_id FROM memories p JOIN compartment_members cm ON cm.compartment_id=p.compartment_id WHERE p.id=new.memory_id AND (new.agent_id IS NULL OR p.agent_id=new.agent_id)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER memory_hints_compartment_update BEFORE UPDATE OF compartment_id,agent_id,memory_id,id ON memory_hints WHEN old.compartment_id IS NOT new.compartment_id OR old.agent_id IS NOT new.agent_id OR old.memory_id IS NOT new.memory_id OR old.id IS NOT new.id BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='agent' AND a.target_id IN (new.agent_id) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=new.agent_id AND a.target_kind='memory' AND a.target_id IN (new.memory_id) UNION SELECT cm.classification_id FROM memories p JOIN compartment_members cm ON cm.compartment_id=p.compartment_id WHERE p.id=new.memory_id AND (new.agent_id IS NULL OR p.agent_id=new.agent_id)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER memory_hints_fts_ai AFTER INSERT ON memory_hints WHEN new.compartment_id IS NULL BEGIN
 INSERT INTO memory_hints_fts(rowid, hint) VALUES(new.rowid, new.hint); END;
CREATE TRIGGER memory_hints_fts_ad AFTER DELETE ON memory_hints WHEN old.compartment_id IS NULL BEGIN
 INSERT INTO memory_hints_fts(memory_hints_fts, rowid, hint) VALUES('delete', old.rowid, old.hint); END;
CREATE TRIGGER memory_hints_fts_au AFTER UPDATE OF hint,compartment_id ON memory_hints BEGIN
 INSERT INTO memory_hints_fts(memory_hints_fts, rowid, hint) SELECT 'delete', old.rowid, old.hint WHERE old.compartment_id IS NULL;
 INSERT INTO memory_hints_fts(rowid, hint) SELECT new.rowid, new.hint WHERE new.compartment_id IS NULL; END;
CREATE TRIGGER session_transcripts_fts_ai AFTER INSERT ON session_transcripts WHEN new.compartment_id IS NULL BEGIN
 INSERT INTO session_transcripts_fts(rowid, content) VALUES(new.rowid, new.content); END;
CREATE TRIGGER session_transcripts_fts_ad AFTER DELETE ON session_transcripts WHEN old.compartment_id IS NULL BEGIN
 INSERT INTO session_transcripts_fts(session_transcripts_fts, rowid, content) VALUES('delete', old.rowid, old.content); END;
CREATE TRIGGER session_transcripts_fts_au AFTER UPDATE OF content,compartment_id ON session_transcripts BEGIN
 INSERT INTO session_transcripts_fts(session_transcripts_fts, rowid, content) SELECT 'delete', old.rowid, old.content WHERE old.compartment_id IS NULL;
 INSERT INTO session_transcripts_fts(rowid, content) SELECT new.rowid, new.content WHERE new.compartment_id IS NULL; END;
CREATE TRIGGER memory_artifacts_fts_ai AFTER INSERT ON memory_artifacts WHEN new.compartment_id IS NULL BEGIN
 INSERT INTO memory_artifacts_fts(rowid, content, source_path) VALUES(new.rowid, new.content, new.source_path); END;
CREATE TRIGGER memory_artifacts_fts_ad AFTER DELETE ON memory_artifacts WHEN old.compartment_id IS NULL BEGIN
 INSERT INTO memory_artifacts_fts(memory_artifacts_fts, rowid, content, source_path) VALUES('delete', old.rowid, old.content, old.source_path); END;
CREATE TRIGGER memory_artifacts_fts_au AFTER UPDATE OF content, source_path,compartment_id ON memory_artifacts BEGIN
 INSERT INTO memory_artifacts_fts(memory_artifacts_fts, rowid, content, source_path) SELECT 'delete', old.rowid, old.content, old.source_path WHERE old.compartment_id IS NULL;
 INSERT INTO memory_artifacts_fts(rowid, content, source_path) SELECT new.rowid, new.content, new.source_path WHERE new.compartment_id IS NULL; END;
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
CREATE INDEX idx_embeddings_source
			ON embeddings(source_type, source_id);
CREATE INDEX idx_embeddings_agent_source ON embeddings(agent_id, source_type, source_id);
CREATE INDEX idx_embeddings_compartment ON embeddings(agent_id,compartment_id);
CREATE TRIGGER embeddings_compartment_insert BEFORE INSERT ON embeddings BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='agent' AND a.target_id IN (COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END))) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='memory' AND a.target_id IN (CASE WHEN new.source_type='memory' THEN new.source_id END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_id,':') UNION ALL SELECT pos+instr(substr(new.source_id,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_id,pos+1),':')>0) SELECT new.source_id UNION SELECT substr(new.source_id,1,pos-1) FROM positions WHERE pos>0) UNION SELECT cm.classification_id FROM memories p JOIN compartment_members cm ON cm.compartment_id=p.compartment_id WHERE p.id=CASE WHEN new.source_type='memory' THEN new.source_id END AND (new.agent_id IS NULL OR p.agent_id=new.agent_id)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER embeddings_compartment_update BEFORE UPDATE OF compartment_id,agent_id,source_id,source_type,id ON embeddings WHEN old.compartment_id IS NOT new.compartment_id OR old.agent_id IS NOT new.agent_id OR old.source_id IS NOT new.source_id OR old.source_type IS NOT new.source_type OR old.id IS NOT new.id BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='agent' AND a.target_id IN (COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END))) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='memory' AND a.target_id IN (CASE WHEN new.source_type='memory' THEN new.source_id END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_id,':') UNION ALL SELECT pos+instr(substr(new.source_id,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_id,pos+1),':')>0) SELECT new.source_id UNION SELECT substr(new.source_id,1,pos-1) FROM positions WHERE pos>0) UNION SELECT cm.classification_id FROM memories p JOIN compartment_members cm ON cm.compartment_id=p.compartment_id WHERE p.id=CASE WHEN new.source_type='memory' THEN new.source_id END AND (new.agent_id IS NULL OR p.agent_id=new.agent_id)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE INDEX embeddings_parent_content_hash ON embeddings(agent_id,source_type,source_id,content_hash);
CREATE INDEX idx_embeddings_staging_source
			ON embeddings_staging(source_type, source_id);
CREATE INDEX idx_embeddings_staging_agent_source
			ON embeddings_staging(agent_id, source_type, source_id);
CREATE INDEX idx_embeddings_staging_compartment ON embeddings_staging(agent_id,compartment_id);
CREATE TRIGGER embeddings_staging_compartment_insert BEFORE INSERT ON embeddings_staging BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='agent' AND a.target_id IN (COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END))) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='memory' AND a.target_id IN (CASE WHEN new.source_type='memory' THEN new.source_id END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_id,':') UNION ALL SELECT pos+instr(substr(new.source_id,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_id,pos+1),':')>0) SELECT new.source_id UNION SELECT substr(new.source_id,1,pos-1) FROM positions WHERE pos>0) UNION SELECT cm.classification_id FROM memories p JOIN compartment_members cm ON cm.compartment_id=p.compartment_id WHERE p.id=CASE WHEN new.source_type='memory' THEN new.source_id END AND (new.agent_id IS NULL OR p.agent_id=new.agent_id)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE TRIGGER embeddings_staging_compartment_update BEFORE UPDATE OF compartment_id,agent_id,source_id,source_type,id ON embeddings_staging WHEN old.compartment_id IS NOT new.compartment_id OR old.agent_id IS NOT new.agent_id OR old.source_id IS NOT new.source_id OR old.source_type IS NOT new.source_type OR old.id IS NOT new.id BEGIN  SELECT RAISE(ABORT,'compartment_required') WHERE EXISTS(SELECT 1 FROM (SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='agent' AND a.target_id IN (COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END))) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='memory' AND a.target_id IN (CASE WHEN new.source_type='memory' THEN new.source_id END) UNION SELECT a.classification_id FROM classification_assignments a WHERE a.agent_id=COALESCE(new.agent_id,(SELECT agent_id FROM memories WHERE id=CASE WHEN new.source_type='memory' THEN new.source_id END)) AND a.target_kind='source' AND a.target_id IN (WITH RECURSIVE positions(pos) AS (SELECT instr(new.source_id,':') UNION ALL SELECT pos+instr(substr(new.source_id,pos+1),':') FROM positions WHERE pos>0 AND instr(substr(new.source_id,pos+1),':')>0) SELECT new.source_id UNION SELECT substr(new.source_id,1,pos-1) FROM positions WHERE pos>0) UNION SELECT cm.classification_id FROM memories p JOIN compartment_members cm ON cm.compartment_id=p.compartment_id WHERE p.id=CASE WHEN new.source_type='memory' THEN new.source_id END AND (new.agent_id IS NULL OR p.agent_id=new.agent_id)) required WHERE NOT EXISTS(SELECT 1 FROM compartment_members cm WHERE cm.compartment_id=new.compartment_id AND cm.classification_id=required.classification_id));END;
CREATE INDEX embeddings_staging_parent_content_hash ON embeddings_staging(agent_id,source_type,source_id,content_hash);
CREATE INDEX idx_embedding_index_failures_target
			ON embedding_index_failures(target_fingerprint, failure_class, last_failed_at);
CREATE INDEX idx_embedding_index_failures_source
			ON embedding_index_failures(source_type, source_id);
CREATE INDEX idx_pending_classification_write_scope ON org_jobs(kind,status,json_extract(params_json,'$.target.agentId'),json_extract(params_json,'$.target.kind'),json_extract(params_json,'$.target.id')) WHERE json_valid(params_json);
CREATE INDEX idx_classification_assignments_write_scope ON classification_assignments(agent_id,target_kind,target_id,classification_id);
CREATE INDEX idx_memories_idempotency_key
		ON memories(
			idempotency_key,
			COALESCE(NULLIF(agent_id, ''), 'default'),
			COALESCE(visibility, 'global'),
			COALESCE(scope, '__NULL__')
		)
		WHERE idempotency_key IS NOT NULL AND is_deleted = 0
	;
CREATE INDEX idx_memories_content_hash_unique
			ON memories(
				content_hash,
				COALESCE(NULLIF(agent_id, ''), 'default'),
				COALESCE(project, ''),
				COALESCE(scope, '__NULL__'),
				COALESCE(visibility, 'global')
			)
			WHERE content_hash IS NOT NULL AND is_deleted = 0
		;
CREATE INDEX idx_memories_dedupe_scope ON memories(agent_id,project,visibility,compartment_id,content_hash) WHERE is_deleted=0;
CREATE INDEX idx_memories_idempotency_scope ON memories(agent_id,project,visibility,compartment_id,idempotency_key) WHERE is_deleted=0;
CREATE INDEX idx_session_checkpoints_author ON session_checkpoints(author_user_id);
CREATE VIEW dreaming_classification_job_agents AS
			SELECT j.id AS job_id, json_extract(j.params_json,'$.target.agentId') AS agent_id
			FROM org_jobs j WHERE j.kind IN ('classify','unclassify') AND j.status IN ('pending','running');
CREATE VIEW dreaming_pass_fences AS
			SELECT p.id AS pass_id, (
				EXISTS(SELECT 1 FROM dreaming_pass_classification_epochs s WHERE s.pass_id=p.id AND s.agent_id=p.agent_id)
				AND NOT EXISTS(SELECT 1 FROM dreaming_pass_classification_epochs s
					LEFT JOIN dreaming_classification_epoch e ON e.agent_id=s.agent_id
					WHERE s.pass_id=p.id AND (s.epoch != COALESCE(e.epoch,0)
						OR EXISTS(SELECT 1 FROM dreaming_classification_job_agents j WHERE j.agent_id=s.agent_id)))
			) AS valid FROM dreaming_passes p;
CREATE TRIGGER dreaming_pass_agent_policy BEFORE INSERT ON dreaming_passes
		WHEN EXISTS(SELECT 1 FROM agents a WHERE a.id=NEW.agent_id AND (a.archived_at IS NOT NULL OR
			(a.kind='organization' AND EXISTS(SELECT 1 FROM organization o WHERE o.id=1 AND o.claimed_at IS NOT NULL AND o.agent_model='personal'))))
		BEGIN SELECT RAISE(ABORT,'org_policy'); END;
CREATE TRIGGER dreaming_pass_classification_epoch AFTER INSERT ON dreaming_passes BEGIN
			INSERT INTO dreaming_pass_classification_epochs(pass_id,agent_id,epoch)
			WITH RECURSIVE scopes(agent_id,rest) AS (
				SELECT NEW.agent_id, COALESCE(NULLIF(NEW.scope_key,''),NEW.agent_id) || ','
				UNION ALL SELECT substr(rest,1,instr(rest,',')-1),substr(rest,instr(rest,',')+1) FROM scopes WHERE rest!=''
			)
			SELECT NEW.id,s.agent_id,COALESCE(e.epoch,0) FROM scopes s LEFT JOIN dreaming_classification_epoch e ON e.agent_id=s.agent_id
			WHERE s.agent_id!='' GROUP BY s.agent_id;
		END;
CREATE TRIGGER dreaming_pass_scope_classification_epoch AFTER UPDATE OF scope_key ON dreaming_passes
		WHEN NEW.status='running' BEGIN
			INSERT OR IGNORE INTO dreaming_pass_classification_epochs(pass_id,agent_id,epoch)
			WITH RECURSIVE scopes(agent_id,rest) AS (
				SELECT NEW.agent_id, COALESCE(NULLIF(NEW.scope_key,''),NEW.agent_id) || ','
				UNION ALL SELECT substr(rest,1,instr(rest,',')-1),substr(rest,instr(rest,',')+1) FROM scopes WHERE rest!=''
			)
			SELECT NEW.id,s.agent_id,COALESCE(e.epoch,0) FROM scopes s LEFT JOIN dreaming_classification_epoch e ON e.agent_id=s.agent_id
			WHERE s.agent_id!='' GROUP BY s.agent_id;
		END;
CREATE TRIGGER dreaming_pass_completion_epoch BEFORE UPDATE OF status ON dreaming_passes
		WHEN OLD.status='running' AND NEW.status='completed' AND NOT EXISTS(SELECT 1 FROM dreaming_pass_fences WHERE pass_id=NEW.id AND valid=1)
		BEGIN SELECT RAISE(ABORT,'compartment_mismatch'); END;
CREATE UNIQUE INDEX idx_dreaming_evidence_lease_partition
		ON dreaming_evidence_leases (agent_id, COALESCE(compartment_id, 0), source_kind, source_id);
CREATE INDEX idx_dreaming_evidence_leases_pass ON dreaming_evidence_leases (pass_id);
CREATE TRIGGER dreaming_classification_epoch_insert
		AFTER INSERT ON classification_assignments BEGIN
			INSERT OR IGNORE INTO dreaming_classification_epoch(agent_id,epoch)
			SELECT agent_id,0 FROM (SELECT NEW.agent_id) WHERE agent_id IS NOT NULL;
			UPDATE dreaming_classification_epoch SET epoch=epoch+1 WHERE agent_id IN (NEW.agent_id);
		END;
CREATE TRIGGER dreaming_classification_epoch_update
		AFTER UPDATE ON classification_assignments BEGIN
			INSERT OR IGNORE INTO dreaming_classification_epoch(agent_id,epoch)
			SELECT agent_id,0 FROM (SELECT OLD.agent_id UNION SELECT NEW.agent_id) WHERE agent_id IS NOT NULL;
			UPDATE dreaming_classification_epoch SET epoch=epoch+1 WHERE agent_id IN (OLD.agent_id,NEW.agent_id);
		END;
CREATE TRIGGER dreaming_classification_epoch_delete
		AFTER DELETE ON classification_assignments BEGIN
			INSERT OR IGNORE INTO dreaming_classification_epoch(agent_id,epoch)
			SELECT agent_id,0 FROM (SELECT OLD.agent_id) WHERE agent_id IS NOT NULL;
			UPDATE dreaming_classification_epoch SET epoch=epoch+1 WHERE agent_id IN (OLD.agent_id);
		END;
CREATE INDEX idx_memory_head_entries_agent
		 ON memory_head_entries(agent_id, entry_id, last_revision DESC);
CREATE INDEX idx_memory_head_entries_compartment ON memory_head_entries(agent_id,compartment_id);
CREATE UNIQUE INDEX idx_memory_head_entries_partition ON memory_head_entries(agent_id,entry_id,COALESCE(compartment_id,0));
CREATE INDEX idx_dreaming_attention_pending
			ON dreaming_attention (agent_id, resolved_at, priority DESC, created_at ASC);
CREATE INDEX idx_dreaming_attention_compartment ON dreaming_attention(agent_id,compartment_id);
CREATE UNIQUE INDEX idx_dreaming_attention_partition ON dreaming_attention(agent_id,kind,subject_ref,COALESCE(compartment_id,0));
CREATE UNIQUE INDEX idx_memory_head_revisions_partition ON memory_head_revisions(agent_id,COALESCE(compartment_id,0),revision);
CREATE INDEX idx_memory_head_revisions_agent ON memory_head_revisions(agent_id,compartment_id,revision DESC);
CREATE INDEX idx_memory_head_revisions_content_hash ON memory_head_revisions(content_hash);
CREATE UNIQUE INDEX idx_memory_head_revisions_entry ON memory_head_revisions(agent_id,COALESCE(compartment_id,0),revision,entry_id);
CREATE UNIQUE INDEX idx_memory_head_revision_entries_partition ON memory_head_revision_entries(agent_id,COALESCE(compartment_id,0),revision,entry_id);
CREATE UNIQUE INDEX idx_memory_head_revision_entries_ordinal ON memory_head_revision_entries(agent_id,COALESCE(compartment_id,0),revision,ordinal);
CREATE INDEX idx_memory_head_revision_entries_entry ON memory_head_revision_entries(agent_id,entry_id,compartment_id,revision DESC);
CREATE UNIQUE INDEX idx_memory_head_publications_partition ON memory_head_publications(agent_id,COALESCE(compartment_id,0),revision);
CREATE INDEX idx_memory_head_publications_pending ON memory_head_publications(agent_id,compartment_id,status,revision DESC);
CREATE TRIGGER dreaming_passes_head_fence_ai AFTER INSERT ON dreaming_passes WHEN NEW.mode = 'incremental-content' BEGIN
			INSERT OR IGNORE INTO memory_md_heads(agent_id,content,content_hash,revision,updated_at,is_current)
				SELECT NEW.agent_id,'','',0,datetime('now'),0 WHERE NEW.compartment_id IS NULL;
			UPDATE dreaming_passes SET head_base_revision = CASE WHEN NEW.compartment_id IS NULL
				THEN (SELECT revision FROM memory_md_heads WHERE agent_id=NEW.agent_id)
				ELSE COALESCE((SELECT MAX(revision) FROM memory_head_revisions WHERE agent_id=NEW.agent_id AND compartment_id IS NEW.compartment_id),0) END WHERE id=NEW.id;
		END;
CREATE TRIGGER memories_head_freshness_au AFTER UPDATE ON memories WHEN  (OLD.agent_id IS NOT NEW.agent_id OR OLD.compartment_id IS NOT NEW.compartment_id OR OLD.content IS NOT NEW.content OR OLD.superseded_by IS NOT NEW.superseded_by OR OLD.stale_at IS NOT NEW.stale_at OR OLD.is_deleted IS NOT NEW.is_deleted OR OLD.visibility IS NOT NEW.visibility OR OLD.scope IS NOT NEW.scope OR OLD.memory_kind IS NOT NEW.memory_kind) BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE (agent_id IN (OLD.agent_id,NEW.agent_id) OR ((COALESCE(OLD.visibility,'global')='global' OR COALESCE(NEW.visibility,'global')='global') AND (agent_id IN (SELECT id FROM agents WHERE read_policy='shared') OR agent_id IN (SELECT id FROM agents WHERE read_policy='group' AND policy_group IN (SELECT policy_group FROM agents WHERE id IN (OLD.agent_id,NEW.agent_id))))) ) AND (OLD.compartment_id IS NULL OR NEW.compartment_id IS NULL);
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN (OLD.agent_id,NEW.agent_id) AND ((OLD.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id)))) OR (NEW.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=NEW.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id)))));
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN (OLD.agent_id,NEW.agent_id) AND ((OLD.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id)))) OR (NEW.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=NEW.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id)))));
				END;
CREATE TRIGGER memories_head_freshness_ad AFTER DELETE ON memories BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE (agent_id IN (OLD.agent_id) OR (COALESCE(OLD.visibility,'global')='global' AND (agent_id IN (SELECT id FROM agents WHERE read_policy='shared') OR agent_id IN (SELECT id FROM agents WHERE read_policy='group' AND policy_group IN (SELECT policy_group FROM agents WHERE id IN (OLD.agent_id))))) ) AND OLD.compartment_id IS NULL;
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN (OLD.agent_id) AND (OLD.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id))));
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN (OLD.agent_id) AND (OLD.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id))));
				END;
CREATE TRIGGER memory_artifacts_head_freshness_au AFTER UPDATE ON memory_artifacts WHEN  (OLD.agent_id IS NOT NEW.agent_id OR OLD.compartment_id IS NOT NEW.compartment_id OR OLD.content IS NOT NEW.content OR OLD.is_deleted IS NOT NEW.is_deleted) BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE agent_id IN (OLD.agent_id,NEW.agent_id) AND (OLD.compartment_id IS NULL OR NEW.compartment_id IS NULL);
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN (OLD.agent_id,NEW.agent_id) AND ((OLD.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id)))) OR (NEW.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=NEW.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id)))));
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN (OLD.agent_id,NEW.agent_id) AND ((OLD.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id)))) OR (NEW.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=NEW.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id)))));
				END;
CREATE TRIGGER memory_artifacts_head_freshness_ad AFTER DELETE ON memory_artifacts BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE agent_id IN (OLD.agent_id) AND OLD.compartment_id IS NULL;
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN (OLD.agent_id) AND (OLD.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id))));
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN (OLD.agent_id) AND (OLD.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id))));
				END;
CREATE TRIGGER session_transcripts_head_freshness_au AFTER UPDATE ON session_transcripts WHEN  (OLD.agent_id IS NOT NEW.agent_id OR OLD.compartment_id IS NOT NEW.compartment_id OR (OLD.completed_at IS NOT NULL AND (OLD.content IS NOT NEW.content OR NEW.completed_at IS NULL))) BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE agent_id IN (OLD.agent_id,NEW.agent_id) AND (OLD.compartment_id IS NULL OR NEW.compartment_id IS NULL);
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN (OLD.agent_id,NEW.agent_id) AND ((OLD.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id)))) OR (NEW.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=NEW.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id)))));
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN (OLD.agent_id,NEW.agent_id) AND ((OLD.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id)))) OR (NEW.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=NEW.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id)))));
				END;
CREATE TRIGGER session_transcripts_head_freshness_ad AFTER DELETE ON session_transcripts BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE agent_id IN (OLD.agent_id) AND OLD.compartment_id IS NULL;
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN (OLD.agent_id) AND (OLD.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id))));
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN (OLD.agent_id) AND (OLD.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id))));
				END;
CREATE TRIGGER session_summaries_head_freshness_au AFTER UPDATE ON session_summaries WHEN (OLD.depth=0 OR NEW.depth=0) AND (OLD.agent_id IS NOT NEW.agent_id OR OLD.compartment_id IS NOT NEW.compartment_id OR (OLD.content IS NOT NEW.content OR OLD.source_ref IS NOT NEW.source_ref OR OLD.source_type IS NOT NEW.source_type OR OLD.depth IS NOT NEW.depth)) BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE agent_id IN (OLD.agent_id,NEW.agent_id) AND (OLD.compartment_id IS NULL OR NEW.compartment_id IS NULL);
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN (OLD.agent_id,NEW.agent_id) AND ((OLD.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id)))) OR (NEW.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=NEW.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id)))));
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN (OLD.agent_id,NEW.agent_id) AND ((OLD.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id)))) OR (NEW.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=NEW.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id)))));
				END;
CREATE TRIGGER session_summaries_head_freshness_ad AFTER DELETE ON session_summaries WHEN OLD.depth=0 BEGIN
					UPDATE memory_md_heads SET revision=revision+1,is_current=0 WHERE agent_id IN (OLD.agent_id) AND OLD.compartment_id IS NULL;
					UPDATE memory_head_revisions SET is_current=0 WHERE agent_id IN (OLD.agent_id) AND (OLD.compartment_id IS NULL OR (memory_head_revisions.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=memory_head_revisions.compartment_id AND audience.classification_id=evidence.classification_id))));
					UPDATE dreaming_passes SET head_base_revision=-1 WHERE status='running' AND mode='incremental-content' AND agent_id IN (OLD.agent_id) AND (OLD.compartment_id IS NULL OR (dreaming_passes.compartment_id IS NOT NULL AND NOT EXISTS (
			SELECT 1 FROM compartment_members evidence WHERE evidence.compartment_id=OLD.compartment_id AND NOT EXISTS (
				SELECT 1 FROM compartment_members audience WHERE audience.compartment_id=dreaming_passes.compartment_id AND audience.classification_id=evidence.classification_id))));
				END;
CREATE INDEX idx_head_revision_identity_citation ON memory_head_revision_entries(agent_id,json_array(revision_id,entry_id));
CREATE UNIQUE INDEX idx_dreaming_history_nodes_partition
		ON dreaming_history_nodes(agent_id,scope_key,COALESCE(compartment_id,0),level,idx);
CREATE UNIQUE INDEX idx_dreaming_history_nodes_pass ON dreaming_history_nodes(pass_id) WHERE pass_id IS NOT NULL;
CREATE INDEX idx_dreaming_history_nodes_compartment ON dreaming_history_nodes(agent_id,compartment_id);
CREATE INDEX idx_memory_artifacts_dreaming_partition_path ON memory_artifacts(agent_id,compartment_id,source_path);
CREATE INDEX idx_memory_artifacts_dreaming_partition_sha ON memory_artifacts(agent_id,compartment_id,source_sha256,COALESCE(source_id,''),COALESCE(is_deleted,0),captured_at DESC,source_path);
CREATE UNIQUE INDEX idx_dreaming_state_partition ON dreaming_state(agent_id,COALESCE(compartment_id,0));
CREATE INDEX idx_dreaming_evidence_consumption_source
			ON dreaming_evidence_consumption(agent_id, source_entry_id, source_kind, source_revision);
CREATE INDEX idx_dreaming_evidence_consumption_pending
			ON dreaming_evidence_consumption(agent_id, source_kind, source_id, source_captured_at, source_revision, delivered_offset, source_length);
CREATE INDEX idx_dreaming_evidence_consumption_continuation
			ON dreaming_evidence_consumption(agent_id, pass_id, delivered_offset, source_length);
CREATE UNIQUE INDEX idx_dreaming_evidence_consumption_partition ON dreaming_evidence_consumption(agent_id,source_kind,source_id,source_captured_at,source_entry_id,source_revision,COALESCE(compartment_id,0));
CREATE INDEX idx_dreaming_evidence_consumption_label ON dreaming_evidence_consumption(agent_id,compartment_id);
CREATE INDEX idx_dreaming_evidence_reviews_agent
			ON dreaming_evidence_reviews (agent_id, reviewed_at DESC);
CREATE UNIQUE INDEX idx_dreaming_evidence_reviews_partition ON dreaming_evidence_reviews(agent_id,source_kind,source_id,source_captured_at,source_entry_id,source_revision,COALESCE(compartment_id,0));
CREATE INDEX idx_dreaming_evidence_reviews_label ON dreaming_evidence_reviews(agent_id,compartment_id);
CREATE INDEX idx_dreaming_evidence_exclusions_active
			ON dreaming_evidence_exclusions (agent_id, resolved_at, requeue_requested_at, excluded_at DESC);
CREATE INDEX idx_dreaming_evidence_exclusions_retry ON dreaming_evidence_exclusions (resolved_at, requeue_requested_at, failure_class, retry_count, last_requeued_at);
CREATE UNIQUE INDEX idx_dreaming_evidence_exclusions_partition ON dreaming_evidence_exclusions(agent_id,source_kind,source_id,COALESCE(compartment_id,0));
CREATE INDEX idx_dreaming_evidence_exclusions_label ON dreaming_evidence_exclusions(agent_id,compartment_id);
CREATE INDEX idx_memory_entity_mentions_compartment ON memory_entity_mentions(agent_id,compartment_id);
CREATE INDEX idx_derived_memory_sources_compartment ON derived_memory_sources(agent_id,compartment_id);
CREATE INDEX idx_memory_history_compartment ON memory_history(agent_id,compartment_id);
CREATE INDEX idx_relations_compartment ON relations(agent_id,compartment_id);
CREATE UNIQUE INDEX idx_entity_aliases_active_unique ON entity_aliases(agent_id, canonical_alias, COALESCE(compartment_id, 0)) WHERE status = 'active';
CREATE INDEX idx_entity_aliases_compartment ON entity_aliases(agent_id, compartment_id);
CREATE INDEX idx_evidence_citations_reverse ON evidence_citations(agent_id,evidence_kind,evidence_id);
CREATE UNIQUE INDEX idx_entity_deps_unique ON entity_dependencies(source_entity_id,target_entity_id,dependency_type,agent_id,COALESCE(compartment_id,0));
CREATE INDEX idx_entities_canonical_name ON entities(canonical_name);
CREATE INDEX idx_entities_agent ON entities(agent_id);
CREATE INDEX idx_entities_pinned ON entities(agent_id, pinned, pinned_at DESC);
CREATE INDEX idx_entities_order
			ON entities(agent_id, pinned DESC, pinned_at DESC, mentions DESC, updated_at DESC, name);
CREATE INDEX idx_entities_extracted_mentions
			ON entities(entity_type, mentions)
			WHERE entity_type = 'extracted';
CREATE INDEX idx_entities_source ON entities(agent_id, source_id, source_path);
CREATE INDEX idx_entities_status ON entities(agent_id, status, updated_at DESC);
CREATE INDEX idx_entities_proposal ON entities(agent_id, proposal_id);
CREATE INDEX idx_entities_agent_updated_id
		ON entities(agent_id, updated_at DESC, id DESC);
CREATE TRIGGER trg_entities_prune_scan_insert
		AFTER INSERT ON entities
		BEGIN
			UPDATE generic_entity_prune_scan_state SET generation = generation + 1 WHERE id = 1;
		END;
CREATE TRIGGER trg_entities_prune_scan_delete
		AFTER DELETE ON entities
		BEGIN
			UPDATE generic_entity_prune_scan_state SET generation = generation + 1 WHERE id = 1;
		END;
CREATE TRIGGER trg_entities_prune_scan_update
		AFTER UPDATE OF name, canonical_name, entity_type, agent_id, pinned, updated_at ON entities
		BEGIN
			UPDATE generic_entity_prune_scan_state SET generation = generation + 1 WHERE id = 1;
		END;
CREATE UNIQUE INDEX idx_entities_person_user ON entities (agent_id, person_user_id) WHERE person_user_id IS NOT NULL;
CREATE INDEX idx_entities_compartment ON entities(agent_id,compartment_id);
CREATE TRIGGER entities_fts_ai AFTER INSERT ON entities WHEN new.compartment_id IS NULL BEGIN
 INSERT INTO entities_fts(rowid, name, canonical_name) VALUES(new.rowid, new.name, new.canonical_name); END;
CREATE TRIGGER entities_fts_ad AFTER DELETE ON entities WHEN old.compartment_id IS NULL BEGIN
 INSERT INTO entities_fts(entities_fts, rowid, name, canonical_name) VALUES('delete', old.rowid, old.name, old.canonical_name); END;
CREATE TRIGGER entities_fts_au AFTER UPDATE OF name, canonical_name,compartment_id ON entities BEGIN
 INSERT INTO entities_fts(entities_fts, rowid, name, canonical_name) SELECT 'delete', old.rowid, old.name, old.canonical_name WHERE old.compartment_id IS NULL;
 INSERT INTO entities_fts(rowid, name, canonical_name) SELECT new.rowid, new.name, new.canonical_name WHERE new.compartment_id IS NULL; END;
CREATE UNIQUE INDEX idx_entities_partition_name ON entities(agent_id,name,COALESCE(compartment_id,0)) WHERE person_user_id IS NULL;
CREATE INDEX idx_entity_aspects_entity ON entity_aspects(entity_id);
CREATE INDEX idx_entity_aspects_agent ON entity_aspects(agent_id);
CREATE INDEX idx_entity_aspects_weight ON entity_aspects(weight DESC);
CREATE INDEX idx_entity_aspects_status
			ON entity_aspects(agent_id, entity_id, status);
CREATE INDEX idx_entity_aspects_proposal
			ON entity_aspects(agent_id, proposal_id);
CREATE INDEX idx_entity_aspects_compartment ON entity_aspects(agent_id,compartment_id);
CREATE UNIQUE INDEX idx_entity_aspects_partition_name ON entity_aspects(entity_id,canonical_name,COALESCE(compartment_id,0));
CREATE VIEW person_identity_grants AS
		SELECT a.id AS agent_id,u.id AS user_id,u.display_name || ' (' || u.username || ')' AS name
		FROM agents a JOIN users u ON u.status='active'
		WHERE a.archived_at IS NULL AND (
			a.kind='organization' OR (a.kind='personal' AND a.owner_user_id=u.id)
			OR (a.kind='team' AND EXISTS(SELECT 1 FROM group_members m JOIN groups g ON g.id=m.group_id
				WHERE m.user_id=u.id AND m.group_id=a.owner_group_id))
			OR (a.kind='legacy' AND (u.role='admin' OR EXISTS(SELECT 1 FROM api_keys k
				WHERE k.user_id=u.id AND k.agent_id=a.id AND k.revoked_at IS NULL
				AND (k.expires_at IS NULL OR k.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')))))
		);
CREATE TRIGGER identity_person_users_insert AFTER INSERT ON users BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE user_id IN (NEW.id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE user_id IN (NEW.id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_users_update AFTER UPDATE OF id,username,display_name,role,status ON users BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE user_id IN (NEW.id,OLD.id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE user_id IN (NEW.id,OLD.id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_users_delete AFTER DELETE ON users BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE user_id IN (OLD.id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE user_id IN (OLD.id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_agents_insert AFTER INSERT ON agents BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE agent_id IN (NEW.id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE agent_id IN (NEW.id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_agents_update AFTER UPDATE OF id,kind,owner_user_id,owner_group_id,archived_at ON agents BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE agent_id IN (NEW.id,OLD.id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE agent_id IN (NEW.id,OLD.id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_agents_delete AFTER DELETE ON agents BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE agent_id IN (OLD.id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE agent_id IN (OLD.id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_group_members_insert AFTER INSERT ON group_members BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE user_id IN (NEW.user_id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE user_id IN (NEW.user_id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_group_members_update AFTER UPDATE OF group_id,user_id ON group_members BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE user_id IN (NEW.user_id,OLD.user_id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE user_id IN (NEW.user_id,OLD.user_id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_group_members_delete AFTER DELETE ON group_members BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE user_id IN (OLD.user_id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE user_id IN (OLD.user_id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_api_keys_insert AFTER INSERT ON api_keys BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE user_id IN (NEW.user_id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE user_id IN (NEW.user_id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_api_keys_update AFTER UPDATE OF user_id,agent_id,revoked_at,expires_at ON api_keys BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE user_id IN (NEW.user_id,OLD.user_id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE user_id IN (NEW.user_id,OLD.user_id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_api_keys_delete AFTER DELETE ON api_keys BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE user_id IN (OLD.user_id)
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE user_id IN (OLD.user_id))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_groups_insert AFTER INSERT ON groups BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE agent_id IN (SELECT id FROM agents WHERE owner_group_id IN (NEW.id))
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE agent_id IN (SELECT id FROM agents WHERE owner_group_id IN (NEW.id)))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_groups_update AFTER UPDATE OF id ON groups BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE agent_id IN (SELECT id FROM agents WHERE owner_group_id IN (NEW.id,OLD.id))
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE agent_id IN (SELECT id FROM agents WHERE owner_group_id IN (NEW.id,OLD.id)))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER identity_person_groups_delete AFTER DELETE ON groups BEGIN 
		INSERT INTO entities(id,agent_id,person_user_id,name,canonical_name,entity_type,compartment_id,status,created_at,updated_at)
		SELECT 'person_' || hex(randomblob(16)),agent_id,user_id,name,'person:' || user_id,'person',NULL,'active',datetime('now'),datetime('now')
		FROM person_identity_grants WHERE agent_id IN (SELECT id FROM agents WHERE owner_group_id IN (OLD.id))
		ON CONFLICT(agent_id,person_user_id) WHERE person_user_id IS NOT NULL DO UPDATE SET
		name=excluded.name,canonical_name=excluded.canonical_name,entity_type='person',compartment_id=NULL,status='active',
		archived_at=NULL,archived_by=NULL,archive_reason=NULL,proposal_id=NULL,proposal_evidence='[]',dreaming_pass_id=NULL,
		updated_at=datetime('now') WHERE entities.name != excluded.name OR entities.canonical_name IS NOT excluded.canonical_name
		OR entities.entity_type != 'person' OR entities.compartment_id IS NOT NULL OR entities.status != 'active'
		OR entities.proposal_id IS NOT NULL OR entities.proposal_evidence != '[]' OR entities.dreaming_pass_id IS NOT NULL;
		UPDATE entities SET status='archived',archived_at=datetime('now'),archived_by='identity-owner',archive_reason='act_as_revoked',updated_at=datetime('now')
		WHERE person_user_id IS NOT NULL AND status != 'archived'
		AND EXISTS(SELECT 1 FROM (SELECT agent_id,person_user_id AS user_id) WHERE agent_id IN (SELECT id FROM agents WHERE owner_group_id IN (OLD.id)))
		AND NOT EXISTS(SELECT 1 FROM person_identity_grants p WHERE p.agent_id=entities.agent_id AND p.user_id=entities.person_user_id);
	 END;
CREATE TRIGGER dreaming_evidence_lease_insert
		BEFORE INSERT ON dreaming_evidence_leases BEGIN
			SELECT CASE WHEN NOT EXISTS (
				SELECT 1 FROM dreaming_passes p JOIN dreaming_pass_fences f ON f.pass_id = p.id
				WHERE p.id = NEW.pass_id AND p.status = 'running'
				AND p.compartment_id IS NEW.compartment_id AND f.valid = 1
				AND instr(',' || COALESCE(NULLIF(p.scope_key, ''), p.agent_id) || ',', ',' || NEW.agent_id || ',') > 0
			) THEN RAISE(ABORT, 'compartment_mismatch') END;
			SELECT CASE WHEN EXISTS (
				SELECT 1 FROM agents a WHERE a.id = NEW.agent_id AND (a.archived_at IS NOT NULL OR
				(a.kind = 'organization' AND EXISTS (SELECT 1 FROM organization o
				WHERE o.id = 1 AND o.claimed_at IS NOT NULL AND o.agent_model = 'personal')))
			) THEN RAISE(ABORT, 'org_policy') END;
			SELECT CASE WHEN NOT EXISTS (
				SELECT 1 FROM memories WHERE NEW.source_kind = 'memory' AND id = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id AND is_deleted = 0
				UNION ALL SELECT 1 FROM memory_artifacts WHERE NEW.source_kind = 'artifact' AND source_path = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id AND is_deleted = 0
				UNION ALL SELECT 1 FROM session_transcripts WHERE NEW.source_kind = 'transcript' AND session_key = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id
				UNION ALL SELECT 1 FROM session_summaries WHERE NEW.source_kind = 'summary' AND id = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id
			) THEN RAISE(ABORT, 'compartment_mismatch') END;
		END;
CREATE TRIGGER dreaming_evidence_lease_update
		BEFORE UPDATE ON dreaming_evidence_leases BEGIN
			SELECT CASE WHEN NOT EXISTS (
				SELECT 1 FROM dreaming_passes p JOIN dreaming_pass_fences f ON f.pass_id = p.id
				WHERE p.id = NEW.pass_id AND p.status = 'running'
				AND p.compartment_id IS NEW.compartment_id AND f.valid = 1
				AND instr(',' || COALESCE(NULLIF(p.scope_key, ''), p.agent_id) || ',', ',' || NEW.agent_id || ',') > 0
			) THEN RAISE(ABORT, 'compartment_mismatch') END;
			SELECT CASE WHEN EXISTS (
				SELECT 1 FROM agents a WHERE a.id = NEW.agent_id AND (a.archived_at IS NOT NULL OR
				(a.kind = 'organization' AND EXISTS (SELECT 1 FROM organization o
				WHERE o.id = 1 AND o.claimed_at IS NOT NULL AND o.agent_model = 'personal')))
			) THEN RAISE(ABORT, 'org_policy') END;
			SELECT CASE WHEN NOT EXISTS (
				SELECT 1 FROM memories WHERE NEW.source_kind = 'memory' AND id = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id AND is_deleted = 0
				UNION ALL SELECT 1 FROM memory_artifacts WHERE NEW.source_kind = 'artifact' AND source_path = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id AND is_deleted = 0
				UNION ALL SELECT 1 FROM session_transcripts WHERE NEW.source_kind = 'transcript' AND session_key = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id
				UNION ALL SELECT 1 FROM session_summaries WHERE NEW.source_kind = 'summary' AND id = NEW.source_id
				AND agent_id = NEW.agent_id AND compartment_id IS NEW.compartment_id
			) THEN RAISE(ABORT, 'compartment_mismatch') END;
		END;
CREATE INDEX idx_dreaming_citation_purge_lookup ON evidence_citations(agent_id,derived_kind,derived_id,evidence_kind,evidence_id);
CREATE TRIGGER memories_evidence_purge AFTER DELETE ON memories BEGIN UPDATE org_jobs SET status='pending',progress_json=NULL,error=NULL,finished_at=NULL WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id AND EXISTS(SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id); INSERT INTO org_jobs(id,kind,status,params_json,created_at) SELECT 'job_recompute_'||lower(hex(randomblob(16))),'recompute','pending',json_object('agentId',old.agent_id),datetime('now') WHERE EXISTS(SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) AND NOT EXISTS(SELECT 1 FROM org_jobs WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id);DELETE FROM entities WHERE agent_id=old.agent_id AND person_user_id IS NULL AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='entity') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='entity' AND c.derived_id=entities.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM entity_attributes WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='attribute') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='attribute' AND c.derived_id=entity_attributes.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM entity_dependencies WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='dependency') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='dependency' AND c.derived_id=entity_dependencies.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM entity_aspects WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='aspect') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='aspect' AND c.derived_id=entity_aspects.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM epistemic_assertions WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='assertion') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='assertion' AND c.derived_id=epistemic_assertions.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM memories WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='memory') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='memory' AND c.derived_id=memories.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM daily_reflections WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='reflection') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='reflection' AND c.derived_id=daily_reflections.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM ontology_proposals WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='proposal') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='proposal' AND c.derived_id=ontology_proposals.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM ontology_contradictions WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='contradiction') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='contradiction' AND c.derived_id=ontology_contradictions.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM entity_communities WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='community') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='community' AND c.derived_id=entity_communities.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM memory_head_entries WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='head_entry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='head_entry' AND c.derived_id=memory_head_entries.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM memory_head_revision_entries WHERE agent_id=old.agent_id  AND json_array(revision_id,entry_id) IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='head_revision') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='head_revision' AND c.derived_id=json_array(memory_head_revision_entries.revision_id,memory_head_revision_entries.entry_id) AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM entity_aliases WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='alias') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='alias' AND c.derived_id=entity_aliases.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM memory_search_telemetry WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='telemetry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='telemetry' AND c.derived_id=memory_search_telemetry.id AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id));DELETE FROM session_recall_events WHERE agent_id=old.agent_id  AND json_array(session_key,context_epoch,item_kind,item_id) IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id) WHERE derived_kind='telemetry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='telemetry' AND c.derived_id=json_array(session_recall_events.session_key,session_recall_events.context_epoch,session_recall_events.item_kind,session_recall_events.item_id) AND NOT(c.evidence_kind='memory' AND c.evidence_id=old.id)); DELETE FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='memory' AND evidence_id=old.id; END;
CREATE TRIGGER session_transcripts_evidence_purge AFTER DELETE ON session_transcripts BEGIN UPDATE org_jobs SET status='pending',progress_json=NULL,error=NULL,finished_at=NULL WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id AND EXISTS(SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key); INSERT INTO org_jobs(id,kind,status,params_json,created_at) SELECT 'job_recompute_'||lower(hex(randomblob(16))),'recompute','pending',json_object('agentId',old.agent_id),datetime('now') WHERE EXISTS(SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) AND NOT EXISTS(SELECT 1 FROM org_jobs WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id);DELETE FROM entities WHERE agent_id=old.agent_id AND person_user_id IS NULL AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='entity') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='entity' AND c.derived_id=entities.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM entity_attributes WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='attribute') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='attribute' AND c.derived_id=entity_attributes.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM entity_dependencies WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='dependency') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='dependency' AND c.derived_id=entity_dependencies.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM entity_aspects WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='aspect') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='aspect' AND c.derived_id=entity_aspects.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM epistemic_assertions WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='assertion') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='assertion' AND c.derived_id=epistemic_assertions.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM memories WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='memory') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='memory' AND c.derived_id=memories.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM daily_reflections WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='reflection') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='reflection' AND c.derived_id=daily_reflections.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM ontology_proposals WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='proposal') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='proposal' AND c.derived_id=ontology_proposals.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM ontology_contradictions WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='contradiction') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='contradiction' AND c.derived_id=ontology_contradictions.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM entity_communities WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='community') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='community' AND c.derived_id=entity_communities.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM memory_head_entries WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='head_entry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='head_entry' AND c.derived_id=memory_head_entries.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM memory_head_revision_entries WHERE agent_id=old.agent_id  AND json_array(revision_id,entry_id) IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='head_revision') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='head_revision' AND c.derived_id=json_array(memory_head_revision_entries.revision_id,memory_head_revision_entries.entry_id) AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM entity_aliases WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='alias') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='alias' AND c.derived_id=entity_aliases.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM memory_search_telemetry WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='telemetry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='telemetry' AND c.derived_id=memory_search_telemetry.id AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key));DELETE FROM session_recall_events WHERE agent_id=old.agent_id  AND json_array(session_key,context_epoch,item_kind,item_id) IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key) WHERE derived_kind='telemetry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='telemetry' AND c.derived_id=json_array(session_recall_events.session_key,session_recall_events.context_epoch,session_recall_events.item_kind,session_recall_events.item_id) AND NOT(c.evidence_kind='transcript' AND c.evidence_id=old.session_key)); DELETE FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='transcript' AND evidence_id=old.session_key; END;
CREATE TRIGGER memory_artifacts_evidence_purge AFTER DELETE ON memory_artifacts BEGIN UPDATE org_jobs SET status='pending',progress_json=NULL,error=NULL,finished_at=NULL WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id AND EXISTS(SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path); INSERT INTO org_jobs(id,kind,status,params_json,created_at) SELECT 'job_recompute_'||lower(hex(randomblob(16))),'recompute','pending',json_object('agentId',old.agent_id),datetime('now') WHERE EXISTS(SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) AND NOT EXISTS(SELECT 1 FROM org_jobs WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id);DELETE FROM entities WHERE agent_id=old.agent_id AND person_user_id IS NULL AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='entity') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='entity' AND c.derived_id=entities.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM entity_attributes WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='attribute') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='attribute' AND c.derived_id=entity_attributes.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM entity_dependencies WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='dependency') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='dependency' AND c.derived_id=entity_dependencies.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM entity_aspects WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='aspect') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='aspect' AND c.derived_id=entity_aspects.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM epistemic_assertions WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='assertion') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='assertion' AND c.derived_id=epistemic_assertions.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM memories WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='memory') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='memory' AND c.derived_id=memories.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM daily_reflections WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='reflection') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='reflection' AND c.derived_id=daily_reflections.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM ontology_proposals WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='proposal') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='proposal' AND c.derived_id=ontology_proposals.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM ontology_contradictions WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='contradiction') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='contradiction' AND c.derived_id=ontology_contradictions.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM entity_communities WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='community') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='community' AND c.derived_id=entity_communities.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM memory_head_entries WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='head_entry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='head_entry' AND c.derived_id=memory_head_entries.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM memory_head_revision_entries WHERE agent_id=old.agent_id  AND json_array(revision_id,entry_id) IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='head_revision') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='head_revision' AND c.derived_id=json_array(memory_head_revision_entries.revision_id,memory_head_revision_entries.entry_id) AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM entity_aliases WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='alias') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='alias' AND c.derived_id=entity_aliases.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM memory_search_telemetry WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='telemetry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='telemetry' AND c.derived_id=memory_search_telemetry.id AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path));DELETE FROM session_recall_events WHERE agent_id=old.agent_id  AND json_array(session_key,context_epoch,item_kind,item_id) IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path) WHERE derived_kind='telemetry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='telemetry' AND c.derived_id=json_array(session_recall_events.session_key,session_recall_events.context_epoch,session_recall_events.item_kind,session_recall_events.item_id) AND NOT(c.evidence_kind='artifact' AND c.evidence_id=old.source_path)); DELETE FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='artifact' AND evidence_id=old.source_path; END;
CREATE TRIGGER session_summaries_evidence_purge AFTER DELETE ON session_summaries BEGIN UPDATE org_jobs SET status='pending',progress_json=NULL,error=NULL,finished_at=NULL WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id AND EXISTS(SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id); INSERT INTO org_jobs(id,kind,status,params_json,created_at) SELECT 'job_recompute_'||lower(hex(randomblob(16))),'recompute','pending',json_object('agentId',old.agent_id),datetime('now') WHERE EXISTS(SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) AND NOT EXISTS(SELECT 1 FROM org_jobs WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id);DELETE FROM entities WHERE agent_id=old.agent_id AND person_user_id IS NULL AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='entity') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='entity' AND c.derived_id=entities.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM entity_attributes WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='attribute') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='attribute' AND c.derived_id=entity_attributes.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM entity_dependencies WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='dependency') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='dependency' AND c.derived_id=entity_dependencies.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM entity_aspects WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='aspect') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='aspect' AND c.derived_id=entity_aspects.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM epistemic_assertions WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='assertion') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='assertion' AND c.derived_id=epistemic_assertions.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM memories WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='memory') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='memory' AND c.derived_id=memories.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM daily_reflections WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='reflection') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='reflection' AND c.derived_id=daily_reflections.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM ontology_proposals WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='proposal') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='proposal' AND c.derived_id=ontology_proposals.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM ontology_contradictions WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='contradiction') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='contradiction' AND c.derived_id=ontology_contradictions.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM entity_communities WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='community') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='community' AND c.derived_id=entity_communities.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM memory_head_entries WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='head_entry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='head_entry' AND c.derived_id=memory_head_entries.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM memory_head_revision_entries WHERE agent_id=old.agent_id  AND json_array(revision_id,entry_id) IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='head_revision') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='head_revision' AND c.derived_id=json_array(memory_head_revision_entries.revision_id,memory_head_revision_entries.entry_id) AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM entity_aliases WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='alias') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='alias' AND c.derived_id=entity_aliases.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM memory_search_telemetry WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='telemetry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='telemetry' AND c.derived_id=memory_search_telemetry.id AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id));DELETE FROM session_recall_events WHERE agent_id=old.agent_id  AND json_array(session_key,context_epoch,item_kind,item_id) IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id) WHERE derived_kind='telemetry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='telemetry' AND c.derived_id=json_array(session_recall_events.session_key,session_recall_events.context_epoch,session_recall_events.item_kind,session_recall_events.item_id) AND NOT(c.evidence_kind='summary' AND c.evidence_id=old.id)); DELETE FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='summary' AND evidence_id=old.id; END;
CREATE TRIGGER entity_attributes_evidence_purge AFTER DELETE ON entity_attributes BEGIN UPDATE org_jobs SET status='pending',progress_json=NULL,error=NULL,finished_at=NULL WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id AND EXISTS(SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id); INSERT INTO org_jobs(id,kind,status,params_json,created_at) SELECT 'job_recompute_'||lower(hex(randomblob(16))),'recompute','pending',json_object('agentId',old.agent_id),datetime('now') WHERE EXISTS(SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) AND NOT EXISTS(SELECT 1 FROM org_jobs WHERE kind='recompute' AND status IN ('pending','running') AND json_extract(params_json,'$.agentId')=old.agent_id);DELETE FROM entities WHERE agent_id=old.agent_id AND person_user_id IS NULL AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='entity') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='entity' AND c.derived_id=entities.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM entity_attributes WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='attribute') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='attribute' AND c.derived_id=entity_attributes.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM entity_dependencies WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='dependency') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='dependency' AND c.derived_id=entity_dependencies.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM entity_aspects WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='aspect') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='aspect' AND c.derived_id=entity_aspects.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM epistemic_assertions WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='assertion') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='assertion' AND c.derived_id=epistemic_assertions.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM memories WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='memory') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='memory' AND c.derived_id=memories.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM daily_reflections WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='reflection') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='reflection' AND c.derived_id=daily_reflections.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM ontology_proposals WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='proposal') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='proposal' AND c.derived_id=ontology_proposals.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM ontology_contradictions WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='contradiction') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='contradiction' AND c.derived_id=ontology_contradictions.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM entity_communities WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='community') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='community' AND c.derived_id=entity_communities.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM memory_head_entries WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='head_entry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='head_entry' AND c.derived_id=memory_head_entries.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM memory_head_revision_entries WHERE agent_id=old.agent_id  AND json_array(revision_id,entry_id) IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='head_revision') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='head_revision' AND c.derived_id=json_array(memory_head_revision_entries.revision_id,memory_head_revision_entries.entry_id) AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM entity_aliases WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='alias') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='alias' AND c.derived_id=entity_aliases.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM memory_search_telemetry WHERE agent_id=old.agent_id  AND id IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='telemetry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='telemetry' AND c.derived_id=memory_search_telemetry.id AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id));DELETE FROM session_recall_events WHERE agent_id=old.agent_id  AND json_array(session_key,context_epoch,item_kind,item_id) IN (SELECT derived_id FROM (SELECT derived_kind,derived_id FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id) WHERE derived_kind='telemetry') AND NOT EXISTS(SELECT 1 FROM evidence_citations c WHERE c.agent_id=old.agent_id AND c.derived_kind='telemetry' AND c.derived_id=json_array(session_recall_events.session_key,session_recall_events.context_epoch,session_recall_events.item_kind,session_recall_events.item_id) AND NOT(c.evidence_kind='attribute' AND c.evidence_id=old.id)); DELETE FROM evidence_citations WHERE agent_id=old.agent_id AND evidence_kind='attribute' AND evidence_id=old.id; END;
CREATE TRIGGER entities_citation_purge AFTER DELETE ON entities BEGIN DELETE FROM evidence_citations WHERE derived_kind='entity' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER entity_attributes_citation_purge AFTER DELETE ON entity_attributes BEGIN DELETE FROM evidence_citations WHERE derived_kind='attribute' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER entity_dependencies_citation_purge AFTER DELETE ON entity_dependencies BEGIN DELETE FROM evidence_citations WHERE derived_kind='dependency' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER entity_aspects_citation_purge AFTER DELETE ON entity_aspects BEGIN DELETE FROM evidence_citations WHERE derived_kind='aspect' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER epistemic_assertions_citation_purge AFTER DELETE ON epistemic_assertions BEGIN DELETE FROM evidence_citations WHERE derived_kind='assertion' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER memories_citation_purge AFTER DELETE ON memories BEGIN DELETE FROM evidence_citations WHERE derived_kind='memory' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER daily_reflections_citation_purge AFTER DELETE ON daily_reflections BEGIN DELETE FROM evidence_citations WHERE derived_kind='reflection' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER ontology_proposals_citation_purge AFTER DELETE ON ontology_proposals BEGIN DELETE FROM evidence_citations WHERE derived_kind='proposal' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER ontology_contradictions_citation_purge AFTER DELETE ON ontology_contradictions BEGIN DELETE FROM evidence_citations WHERE derived_kind='contradiction' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER entity_communities_citation_purge AFTER DELETE ON entity_communities BEGIN DELETE FROM evidence_citations WHERE derived_kind='community' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER memory_head_entries_citation_purge AFTER DELETE ON memory_head_entries BEGIN DELETE FROM evidence_citations WHERE derived_kind='head_entry' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER memory_head_revision_entries_citation_purge AFTER DELETE ON memory_head_revision_entries BEGIN DELETE FROM evidence_citations WHERE derived_kind='head_revision' AND agent_id=old.agent_id AND derived_id=json_array(old.revision_id,old.entry_id); END;
CREATE TRIGGER entity_aliases_citation_purge AFTER DELETE ON entity_aliases BEGIN DELETE FROM evidence_citations WHERE derived_kind='alias' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER memory_search_telemetry_citation_purge AFTER DELETE ON memory_search_telemetry BEGIN DELETE FROM evidence_citations WHERE derived_kind='telemetry' AND agent_id=old.agent_id AND derived_id=old.id; END;
CREATE TRIGGER session_recall_events_citation_purge AFTER DELETE ON session_recall_events BEGIN DELETE FROM evidence_citations WHERE derived_kind='telemetry' AND agent_id=old.agent_id AND derived_id=json_array(old.session_key,old.context_epoch,old.item_kind,old.item_id); END;
CREATE INDEX idx_hook_transcript_upload_expiry ON hook_transcript_uploads(updated_at,id);
CREATE INDEX idx_hook_transcript_upload_state ON hook_transcript_uploads(storage_state,principal_id,id);
CREATE TRIGGER hook_transcript_capacity_update AFTER UPDATE OF reserved_bytes ON hook_transcript_uploads
		BEGIN UPDATE source_import_capacity SET reserved_bytes = reserved_bytes - OLD.reserved_bytes + NEW.reserved_bytes WHERE id = 1; END;
CREATE TRIGGER hook_transcript_capacity_delete AFTER DELETE ON hook_transcript_uploads
		BEGIN UPDATE source_import_capacity SET reserved_bytes = reserved_bytes - OLD.reserved_bytes WHERE id = 1; END;
CREATE INDEX idx_hook_transcript_receipt_expiry ON hook_transcript_receipts(consumed_at,id);
CREATE INDEX idx_hook_transcript_receipt_binding ON hook_transcript_receipts(principal_id,credential_kind,credential_id,agent_id,harness,session_key,sha256,consumed_at DESC,id);
CREATE INDEX idx_hook_transcript_receipt_session ON hook_transcript_receipts(agent_id,session_key,id);
CREATE INDEX idx_hook_transcript_receipt_job ON hook_transcript_receipts(agent_id,json_extract(result_json,'$.transcriptCaptureJobId'));
CREATE INDEX idx_hook_transcript_upload_job ON hook_transcript_uploads(agent_id,json_extract(result_json,'$.transcriptCaptureJobId'));
CREATE TRIGGER hook_transcript_consume_receipt AFTER UPDATE OF storage_state ON hook_transcript_uploads
        WHEN NEW.storage_state = 'consumed' AND OLD.storage_state <> 'consumed'
        BEGIN
            INSERT INTO hook_transcript_receipts (id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,size_bytes,boundary,base_offset,base_sha256,result_json,consumed_at)
            VALUES (NEW.id,NEW.agent_id,NEW.principal_id,NEW.credential_kind,NEW.credential_id,NEW.harness,NEW.session_key,NEW.sha256,NEW.upload_size,NEW.boundary,NEW.base_offset,NEW.base_sha256,NEW.result_json,NEW.updated_at);
        END;
CREATE INDEX idx_auth_sessions_source_key ON auth_sessions(source_key_id) WHERE source_key_id IS NOT NULL;
CREATE UNIQUE INDEX idx_document_import_jobs_source ON document_import_jobs(source_id,agent_id);
CREATE INDEX idx_api_keys_parent ON api_keys(parent_key_id) WHERE parent_key_id IS NOT NULL;
CREATE TRIGGER api_keys_revoke_descendants AFTER UPDATE OF revoked_at ON api_keys
		WHEN NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL
		BEGIN
			UPDATE api_keys SET revoked_at=NEW.revoked_at WHERE revoked_at IS NULL AND id IN (
				WITH RECURSIVE descendants(id) AS (SELECT id FROM api_keys WHERE parent_key_id=NEW.id UNION SELECT k.id FROM api_keys k JOIN descendants d ON k.parent_key_id=d.id)
				SELECT id FROM descendants
			);
		END;
CREATE INDEX idx_import_content_registry_lookup ON import_content_registry(agent_id,content_hash,compartment_id);
CREATE INDEX idx_import_content_registry_author ON import_content_registry(author_user_id,agent_id,content_hash);
CREATE INDEX idx_vector_shard_members_embedding ON vector_shard_members(projection,embedding_id,partition_id);
CREATE INDEX idx_vector_shard_recall_scope ON vector_shard_recall_rows(partition_id,is_current,memory_scope,is_aggregate,memory_id);
CREATE TRIGGER vector_shard_recall_ai AFTER INSERT ON vector_shard_recall_rows BEGIN UPDATE vector_shard_keys SET recall_indexed_count=recall_indexed_count+1,recall_eligible_count=recall_eligible_count+CASE WHEN new.is_current=1 AND new.memory_scope IS NULL AND new.is_aggregate=0 THEN +1 ELSE 0 END WHERE id=new.partition_id; END;
CREATE TRIGGER vector_shard_recall_ad AFTER DELETE ON vector_shard_recall_rows BEGIN UPDATE vector_shard_keys SET recall_indexed_count=recall_indexed_count-1,recall_eligible_count=recall_eligible_count+CASE WHEN old.is_current=1 AND old.memory_scope IS NULL AND old.is_aggregate=0 THEN -1 ELSE 0 END WHERE id=old.partition_id; END;
CREATE INDEX idx_vector_shard_keys_admission ON vector_shard_keys(projection,compartment_id,embedding_compartment_id,retired_generation,generation,agent_id,visibility,project,in_flight_jobs,row_count);
CREATE INDEX idx_vector_shard_members_partition ON vector_shard_members(partition_id,embedding_id);
CREATE TRIGGER vector_shard_members_ai AFTER INSERT ON vector_shard_members BEGIN UPDATE vector_shard_keys SET row_count=row_count+1 WHERE id=new.partition_id; DELETE FROM vector_shard_singletons WHERE partition_id=new.partition_id; END;
CREATE TRIGGER vector_shard_members_ad AFTER DELETE ON vector_shard_members BEGIN UPDATE vector_shard_keys SET row_count=row_count-1 WHERE id=old.partition_id; DELETE FROM vector_shard_singletons WHERE partition_id=old.partition_id; DELETE FROM vector_shard_recall_rows WHERE partition_id=old.partition_id AND embedding_id=old.embedding_id; END;
CREATE INDEX idx_cold_author_compartment ON memories_cold(author_user_id,agent_id,compartment_id);
CREATE INDEX idx_transcript_import_conversations_source ON transcript_import_conversations(agent_id,owner_source_id);
CREATE INDEX idx_transcript_import_harness ON transcript_import_conversations(agent_id,harness);
CREATE INDEX idx_transcript_conversation_identity ON transcript_import_conversations(agent_id,external_identity,COALESCE(compartment_id,0));
CREATE TRIGGER transcript_import_compartment_update AFTER UPDATE OF compartment_id ON session_transcripts BEGIN
		UPDATE transcript_import_conversations SET compartment_id=NEW.compartment_id WHERE agent_id=NEW.agent_id AND canonical_key=NEW.session_key;
	END;
CREATE INDEX idx_fts_shard_keys_admission ON fts_shard_keys(base,agent_id,compartment_id,embedding_compartment_id,retired_generation,generation,visibility,project,in_flight_jobs,row_count);
CREATE INDEX idx_fts_shard_members_partition ON fts_shard_members(partition_id,rowid);
CREATE INDEX idx_fts_shard_members_row ON fts_shard_members(base,rowid,generation);
CREATE INDEX idx_fts_shard_keys_agent ON fts_shard_keys(base,agent_id,id);
CREATE INDEX idx_fts_shard_keys_fingerprint ON fts_shard_keys(base,fingerprint,generation);
CREATE INDEX idx_fts_shard_keys_retired ON fts_shard_keys(base,retired_generation,id);
CREATE INDEX idx_fts_shard_pending_admission ON fts_shard_pending(base,agent_id,compartment_id,embedding_compartment_id,visibility,project,in_flight_jobs);
CREATE TRIGGER fts_pending_insert AFTER INSERT ON fts_shard_pending_rows BEGIN INSERT INTO fts_shard_pending VALUES(new.base,new.fingerprint,new.agent_id,new.visibility,new.project,new.compartment_id,new.embedding_compartment_id,new.in_flight_jobs,1) ON CONFLICT(base,fingerprint) DO UPDATE SET dirty_count=dirty_count+1; END;
CREATE TRIGGER fts_pending_delete AFTER DELETE ON fts_shard_pending_rows BEGIN UPDATE fts_shard_pending SET dirty_count=dirty_count-1 WHERE base=old.base AND fingerprint=old.fingerprint;DELETE FROM fts_shard_pending WHERE base=old.base AND fingerprint=old.fingerprint AND dirty_count=0;END;
CREATE TRIGGER fts_dirty_delete AFTER DELETE ON fts_shard_dirty BEGIN DELETE FROM fts_shard_pending_rows WHERE base=old.base AND rowid=old.rowid;END;
CREATE INDEX idx_org_jobs_classification_target ON org_jobs(kind,CAST(json_extract(CASE WHEN json_valid(params_json) THEN params_json ELSE '{}' END,'$.target.kind') AS TEXT),CAST(json_extract(CASE WHEN json_valid(params_json) THEN params_json ELSE '{}' END,'$.target.agentId') AS TEXT),CAST(json_extract(CASE WHEN json_valid(params_json) THEN params_json ELSE '{}' END,'$.target.id') AS TEXT));
CREATE INDEX idx_fts_shard_pending_rows_agent ON fts_shard_pending_rows(base,agent_id,rowid);
CREATE TRIGGER fts_admission_memories_fts_ai AFTER INSERT ON memories BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('memories_fts',new.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memories_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.content,r.agent_id,CASE WHEN r.visibility='global' THEN 'global' WHEN r.visibility='archived' THEN 'archived' ELSE 'private' END visibility,r.project project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=r.id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (r.source_id,'session:'||r.source_id,CASE WHEN substr(r.source_id,1,8)='session:' THEN substr(r.source_id,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM memories r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (new.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memories_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memories_fts' AND (r.rowid IN (new.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_memories_fts_au AFTER UPDATE OF rowid,content,id,agent_id,visibility,project,compartment_id,source_id ON memories BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('memories_fts',old.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT INTO fts_shard_dirty(base,rowid) VALUES('memories_fts',new.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memories_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.content,r.agent_id,CASE WHEN r.visibility='global' THEN 'global' WHEN r.visibility='archived' THEN 'archived' ELSE 'private' END visibility,r.project project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=r.id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (r.source_id,'session:'||r.source_id,CASE WHEN substr(r.source_id,1,8)='session:' THEN substr(r.source_id,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM memories r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (old.rowid,new.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memories_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memories_fts' AND (r.rowid IN (old.rowid,new.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_memories_fts_ad AFTER DELETE ON memories BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('memories_fts',old.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memories_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.content,r.agent_id,CASE WHEN r.visibility='global' THEN 'global' WHEN r.visibility='archived' THEN 'archived' ELSE 'private' END visibility,r.project project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=r.id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (r.source_id,'session:'||r.source_id,CASE WHEN substr(r.source_id,1,8)='session:' THEN substr(r.source_id,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM memories r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (old.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memories_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memories_fts' AND (r.rowid IN (old.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_memory_hints_fts_ai AFTER INSERT ON memory_hints BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('memory_hints_fts',new.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memory_hints_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.hint,r.agent_id,CASE WHEN m.visibility='global' THEN 'global' WHEN m.visibility='archived' THEN 'archived' ELSE 'private' END visibility,m.project project,m.compartment_id,r.compartment_id embedding_compartment_id,(SELECT json_group_array(value) FROM (SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=r.memory_id) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) UNION SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=m.id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (m.source_id,'session:'||m.source_id,CASE WHEN substr(m.source_id,1,8)='session:' THEN substr(m.source_id,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=m.source_id OR substr(m.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) ORDER BY value)) in_flight_jobs,0 recall_kind FROM memory_hints r JOIN memories m ON m.id=r.memory_id AND m.agent_id=r.agent_id WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (new.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memory_hints_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memory_hints_fts' AND (r.rowid IN (new.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_memory_hints_fts_au AFTER UPDATE OF rowid,hint,id,agent_id,compartment_id,memory_id ON memory_hints BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('memory_hints_fts',old.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT INTO fts_shard_dirty(base,rowid) VALUES('memory_hints_fts',new.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memory_hints_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.hint,r.agent_id,CASE WHEN m.visibility='global' THEN 'global' WHEN m.visibility='archived' THEN 'archived' ELSE 'private' END visibility,m.project project,m.compartment_id,r.compartment_id embedding_compartment_id,(SELECT json_group_array(value) FROM (SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=r.memory_id) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) UNION SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=m.id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (m.source_id,'session:'||m.source_id,CASE WHEN substr(m.source_id,1,8)='session:' THEN substr(m.source_id,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=m.source_id OR substr(m.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) ORDER BY value)) in_flight_jobs,0 recall_kind FROM memory_hints r JOIN memories m ON m.id=r.memory_id AND m.agent_id=r.agent_id WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (old.rowid,new.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memory_hints_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memory_hints_fts' AND (r.rowid IN (old.rowid,new.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_memory_hints_fts_ad AFTER DELETE ON memory_hints BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('memory_hints_fts',old.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memory_hints_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.hint,r.agent_id,CASE WHEN m.visibility='global' THEN 'global' WHEN m.visibility='archived' THEN 'archived' ELSE 'private' END visibility,m.project project,m.compartment_id,r.compartment_id embedding_compartment_id,(SELECT json_group_array(value) FROM (SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=r.memory_id) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) UNION SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=m.id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (m.source_id,'session:'||m.source_id,CASE WHEN substr(m.source_id,1,8)='session:' THEN substr(m.source_id,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=m.source_id OR substr(m.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) ORDER BY value)) in_flight_jobs,0 recall_kind FROM memory_hints r JOIN memories m ON m.id=r.memory_id AND m.agent_id=r.agent_id WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (old.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memory_hints_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memory_hints_fts' AND (r.rowid IN (old.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_memory_hints_fts_parent_ai AFTER INSERT ON memories BEGIN INSERT INTO fts_shard_dirty(base,rowid) SELECT 'memory_hints_fts',rowid FROM memory_hints WHERE memory_id=new.id AND agent_id=new.agent_id ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memory_hints_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.hint,r.agent_id,CASE WHEN m.visibility='global' THEN 'global' WHEN m.visibility='archived' THEN 'archived' ELSE 'private' END visibility,m.project project,m.compartment_id,r.compartment_id embedding_compartment_id,(SELECT json_group_array(value) FROM (SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=r.memory_id) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) UNION SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=m.id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (m.source_id,'session:'||m.source_id,CASE WHEN substr(m.source_id,1,8)='session:' THEN substr(m.source_id,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=m.source_id OR substr(m.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) ORDER BY value)) in_flight_jobs,0 recall_kind FROM memory_hints r JOIN memories m ON m.id=r.memory_id AND m.agent_id=r.agent_id WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (SELECT rowid FROM memory_hints WHERE memory_id=new.id AND agent_id=new.agent_id))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memory_hints_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memory_hints_fts' AND (r.rowid IN (SELECT rowid FROM memory_hints WHERE memory_id=new.id AND agent_id=new.agent_id))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_memory_hints_fts_parent_au AFTER UPDATE OF id,agent_id,visibility,project,compartment_id,source_id ON memories BEGIN INSERT INTO fts_shard_dirty(base,rowid) SELECT 'memory_hints_fts',rowid FROM memory_hints WHERE (memory_id=new.id AND agent_id=new.agent_id) OR (memory_id=old.id AND agent_id=old.agent_id) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memory_hints_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.hint,r.agent_id,CASE WHEN m.visibility='global' THEN 'global' WHEN m.visibility='archived' THEN 'archived' ELSE 'private' END visibility,m.project project,m.compartment_id,r.compartment_id embedding_compartment_id,(SELECT json_group_array(value) FROM (SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=r.memory_id) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) UNION SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=m.id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (m.source_id,'session:'||m.source_id,CASE WHEN substr(m.source_id,1,8)='session:' THEN substr(m.source_id,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=m.source_id OR substr(m.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) ORDER BY value)) in_flight_jobs,0 recall_kind FROM memory_hints r JOIN memories m ON m.id=r.memory_id AND m.agent_id=r.agent_id WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (SELECT rowid FROM memory_hints WHERE (memory_id=new.id AND agent_id=new.agent_id) OR (memory_id=old.id AND agent_id=old.agent_id)))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memory_hints_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memory_hints_fts' AND (r.rowid IN (SELECT rowid FROM memory_hints WHERE (memory_id=new.id AND agent_id=new.agent_id) OR (memory_id=old.id AND agent_id=old.agent_id)))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_memory_hints_fts_parent_ad AFTER DELETE ON memories BEGIN INSERT INTO fts_shard_dirty(base,rowid) SELECT 'memory_hints_fts',rowid FROM memory_hints WHERE memory_id=old.id AND agent_id=old.agent_id ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memory_hints_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.hint,r.agent_id,CASE WHEN m.visibility='global' THEN 'global' WHEN m.visibility='archived' THEN 'archived' ELSE 'private' END visibility,m.project project,m.compartment_id,r.compartment_id embedding_compartment_id,(SELECT json_group_array(value) FROM (SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=r.memory_id) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) UNION SELECT value FROM json_each((CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='memory' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT)=m.id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (m.source_id,'session:'||m.source_id,CASE WHEN substr(m.source_id,1,8)='session:' THEN substr(m.source_id,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=m.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=m.source_id OR substr(m.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END)) ORDER BY value)) in_flight_jobs,0 recall_kind FROM memory_hints r JOIN memories m ON m.id=r.memory_id AND m.agent_id=r.agent_id WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (SELECT rowid FROM memory_hints WHERE memory_id=old.id AND agent_id=old.agent_id))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memory_hints_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memory_hints_fts' AND (r.rowid IN (SELECT rowid FROM memory_hints WHERE memory_id=old.id AND agent_id=old.agent_id))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_session_transcripts_fts_ai AFTER INSERT ON session_transcripts BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('session_transcripts_fts',new.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'session_transcripts_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.content,r.agent_id,'global' visibility,r.project project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (r.session_key,'session:'||r.session_key,CASE WHEN substr(r.session_key,1,8)='session:' THEN substr(r.session_key,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM session_transcripts r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (new.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='session_transcripts_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='session_transcripts_fts' AND (r.rowid IN (new.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_session_transcripts_fts_au AFTER UPDATE OF rowid,content,agent_id,project,compartment_id,source_id,session_key ON session_transcripts BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('session_transcripts_fts',old.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT INTO fts_shard_dirty(base,rowid) VALUES('session_transcripts_fts',new.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'session_transcripts_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.content,r.agent_id,'global' visibility,r.project project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (r.session_key,'session:'||r.session_key,CASE WHEN substr(r.session_key,1,8)='session:' THEN substr(r.session_key,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM session_transcripts r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (old.rowid,new.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='session_transcripts_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='session_transcripts_fts' AND (r.rowid IN (old.rowid,new.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_session_transcripts_fts_ad AFTER DELETE ON session_transcripts BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('session_transcripts_fts',old.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'session_transcripts_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.content,r.agent_id,'global' visibility,r.project project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (r.session_key,'session:'||r.session_key,CASE WHEN substr(r.session_key,1,8)='session:' THEN substr(r.session_key,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM session_transcripts r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (old.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='session_transcripts_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='session_transcripts_fts' AND (r.rowid IN (old.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_memory_artifacts_fts_ai AFTER INSERT ON memory_artifacts BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('memory_artifacts_fts',new.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memory_artifacts_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.content,r.source_path,r.agent_id,'global' visibility,r.project project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (r.session_key,'session:'||r.session_key,CASE WHEN substr(r.session_key,1,8)='session:' THEN substr(r.session_key,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM memory_artifacts r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (new.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memory_artifacts_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memory_artifacts_fts' AND (r.rowid IN (new.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_memory_artifacts_fts_au AFTER UPDATE OF rowid,content,source_path,agent_id,project,compartment_id,source_id,session_key ON memory_artifacts BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('memory_artifacts_fts',old.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT INTO fts_shard_dirty(base,rowid) VALUES('memory_artifacts_fts',new.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memory_artifacts_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.content,r.source_path,r.agent_id,'global' visibility,r.project project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (r.session_key,'session:'||r.session_key,CASE WHEN substr(r.session_key,1,8)='session:' THEN substr(r.session_key,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM memory_artifacts r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (old.rowid,new.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memory_artifacts_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memory_artifacts_fts' AND (r.rowid IN (old.rowid,new.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_memory_artifacts_fts_ad AFTER DELETE ON memory_artifacts BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('memory_artifacts_fts',old.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'memory_artifacts_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.content,r.source_path,r.agent_id,'global' visibility,r.project project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='session' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id') AS TEXT) IN (r.session_key,'session:'||r.session_key,CASE WHEN substr(r.session_key,1,8)='session:' THEN substr(r.session_key,9) END) UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM memory_artifacts r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (old.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='memory_artifacts_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='memory_artifacts_fts' AND (r.rowid IN (old.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_entities_fts_ai AFTER INSERT ON entities BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('entities_fts',new.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'entities_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.name,r.canonical_name,r.agent_id,'global' visibility,NULL project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM entities r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (new.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='entities_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='entities_fts' AND (r.rowid IN (new.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_entities_fts_au AFTER UPDATE OF rowid,name,canonical_name,id,agent_id,compartment_id,source_id ON entities BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('entities_fts',old.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT INTO fts_shard_dirty(base,rowid) VALUES('entities_fts',new.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'entities_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.name,r.canonical_name,r.agent_id,'global' visibility,NULL project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM entities r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (old.rowid,new.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='entities_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='entities_fts' AND (r.rowid IN (old.rowid,new.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER fts_admission_entities_fts_ad AFTER DELETE ON entities BEGIN INSERT INTO fts_shard_dirty(base,rowid) VALUES('entities_fts',old.rowid) ON CONFLICT(base,rowid) DO UPDATE SET rowid=excluded.rowid;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT 'entities_fts',r.rowid,json_array(r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,json(r.in_flight_jobs),r.recall_kind),r.agent_id,r.visibility,r.project,r.compartment_id,r.embedding_compartment_id,r.in_flight_jobs FROM (SELECT r.rowid,r.name,r.canonical_name,r.agent_id,'global' visibility,NULL project,r.compartment_id,r.compartment_id embedding_compartment_id,(CASE WHEN EXISTS(SELECT 1 FROM org_jobs WHERE kind IN ('classify')) THEN (SELECT json_group_array(job_id) FROM (SELECT _signet_classification_job.id job_id,json_extract(CASE WHEN json_valid(_signet_classification_job.params_json) THEN _signet_classification_job.params_json ELSE '{}' END,'$.id') classification_id FROM (SELECT id FROM (SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='agent' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id UNION ALL SELECT _signet_classification_job_target.id FROM org_jobs _signet_classification_job_target WHERE _signet_classification_job_target.kind IN ('classify') AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.kind') AS TEXT)='source' AND CAST(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.agentId') AS TEXT)=r.agent_id AND (json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')=r.source_id OR substr(r.source_id,1,length(json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id'))+1)=json_extract(CASE WHEN json_valid(_signet_classification_job_target.params_json) THEN _signet_classification_job_target.params_json ELSE '{}' END,'$.target.id')||':')) LIMIT -1) _signet_classification_job_target_id CROSS JOIN org_jobs _signet_classification_job ON _signet_classification_job.id=_signet_classification_job_target_id.id WHERE _signet_classification_job.kind='classify' AND _signet_classification_job.status IN ('pending','running','failed') ORDER BY job_id)) ELSE '[]' END) in_flight_jobs,0 recall_kind FROM entities r WHERE r.agent_id IS NOT NULL AND length(r.agent_id)>0 AND (r.rowid IN (old.rowid))) r WHERE 1 ON CONFLICT(base,rowid,fingerprint) DO NOTHING;INSERT OR IGNORE INTO fts_shard_pending_rows(base,rowid,fingerprint,agent_id,visibility,project,compartment_id,embedding_compartment_id,in_flight_jobs) SELECT m.base,m.rowid,k.fingerprint,k.agent_id,k.visibility,k.project,k.compartment_id,k.embedding_compartment_id,k.in_flight_jobs FROM fts_shard_members m JOIN fts_shard_keys k ON k.id=m.partition_id WHERE m.base='entities_fts' AND k.retired_generation IS NULL AND k.generation<=(SELECT active_generation FROM fts_shard_repairs WHERE base=m.base) AND m.rowid IN(SELECT r.rowid FROM fts_shard_dirty r WHERE r.base='entities_fts' AND (r.rowid IN (old.rowid))) ON CONFLICT(base,rowid,fingerprint) DO NOTHING; END;
CREATE TRIGGER hook_head_finalized_insert AFTER INSERT ON hook_transcript_heads WHEN NEW.closed = 1 AND NEW.ever_finalized = 0 BEGIN
			UPDATE hook_transcript_heads SET ever_finalized = 1 WHERE agent_id = NEW.agent_id AND session_key = NEW.session_key;
		END;
CREATE TRIGGER hook_head_finalized_update AFTER UPDATE ON hook_transcript_heads WHEN (OLD.ever_finalized = 1 OR NEW.closed = 1) AND NEW.ever_finalized = 0 BEGIN
			UPDATE hook_transcript_heads SET ever_finalized = 1 WHERE agent_id = NEW.agent_id AND session_key = NEW.session_key;
		END;
CREATE INDEX idx_memory_history_supersede_predecessor ON memory_history(CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.supersedes') END) WHERE event='supersede_detached';
CREATE INDEX idx_memory_history_supersede_window ON memory_history(created_at) WHERE event='supersede_detached';
CREATE TRIGGER users_everyone_insert AFTER INSERT ON users BEGIN INSERT OR IGNORE INTO group_members (group_id,user_id,role,managed_by,created_at) SELECT 'everyone',NEW.id,'member','signet',COALESCE(NEW.updated_at,NEW.created_at) WHERE NEW.status='active' AND EXISTS(SELECT 1 FROM groups WHERE id='everyone'); END;
CREATE TRIGGER users_everyone_status AFTER UPDATE OF status ON users WHEN OLD.status IS NOT NEW.status BEGIN
			DELETE FROM group_members WHERE group_id='everyone' AND user_id=NEW.id AND NEW.status<>'active';
			INSERT OR IGNORE INTO group_members (group_id,user_id,role,managed_by,created_at) SELECT 'everyone',NEW.id,'member','signet',COALESCE(NEW.updated_at,NEW.created_at) WHERE NEW.status='active' AND EXISTS(SELECT 1 FROM groups WHERE id='everyone');
		END;
CREATE TRIGGER users_everyone_delete AFTER DELETE ON users BEGIN
			DELETE FROM group_members WHERE group_id='everyone' AND user_id=OLD.id;
		END;
CREATE TRIGGER groups_everyone_delete BEFORE DELETE ON groups WHEN OLD.id='everyone' BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
CREATE TRIGGER groups_everyone_update BEFORE UPDATE OF id,name,managed_by,idp_group ON groups WHEN OLD.id='everyone' AND (NEW.id IS NOT OLD.id OR NEW.name IS NOT OLD.name OR NEW.managed_by IS NOT 'signet' OR NEW.idp_group IS NOT NULL) BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
CREATE TRIGGER group_members_everyone_insert BEFORE INSERT ON group_members WHEN NEW.group_id='everyone' AND (NEW.role<>'member' OR NEW.managed_by<>'signet' OR NOT EXISTS(SELECT 1 FROM users WHERE id=NEW.user_id AND status='active')) BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
CREATE TRIGGER group_members_everyone_update BEFORE UPDATE ON group_members WHEN OLD.group_id='everyone' OR NEW.group_id='everyone' BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
CREATE TRIGGER group_members_everyone_delete BEFORE DELETE ON group_members WHEN OLD.group_id='everyone' AND EXISTS(SELECT 1 FROM users WHERE id=OLD.user_id AND status='active') BEGIN
			SELECT RAISE(ABORT,'everyone_team');
		END;
CREATE INDEX idx_email_outbox_due ON email_outbox (status, next_attempt_at);
CREATE INDEX idx_email_outbox_ref ON email_outbox (ref_id, created_at);
CREATE INDEX idx_email_outbox_finished ON email_outbox (status, updated_at);
CREATE INDEX idx_password_reset_user ON password_reset_tokens (user_id, used_at);
PRAGMA user_version=0;
COMMIT;
PRAGMA foreign_keys=OFF;
