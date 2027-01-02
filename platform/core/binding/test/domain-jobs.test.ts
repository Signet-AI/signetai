import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	domainCall,
	domainParentCall,
	maintenanceCall,
	open,
	type DomainScope,
	type IsolationPrincipal,
} from "@signet/core-binding";

const now = "2026-12-27T00:00:00.000Z";
const expiresAt = "2026-12-27T00:01:00.000Z";
const scope: DomainScope = { agentId: "worker-agent", project: "project-a", compartmentId: null, sessionKey: null };
const principal = { kind: "local" } as const;
const target = { kind: "agent", scope } as const;
const head = { now, deadlineMs: 1_000 };

test("native retention archives an expired tombstone and removes its vectors atomically", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const old = "2020-01-01T00:00:00.000Z";
		db.prepare(`INSERT INTO memories (id,agent_id,content,type,project,is_deleted,deleted_at,created_at,updated_at)
			VALUES ('expired',?1,'old evidence','fact','project-a',1,?2,?2,?2),
			       ('live',?1,'current evidence','fact','project-a',0,NULL,?2,?2),
			       ('sibling',?1,'same agent, other project','fact','project-b',1,?2,?2,?2)`).run(scope.agentId, old);
		for (const table of ["embeddings", "embeddings_staging"]) {
			db.prepare(`INSERT INTO ${table}(id,source_type,source_id,agent_id,content_hash,chunk_text,vector,dimensions,created_at)
				VALUES ('expired-vector','memory','expired',?1,'expired-hash','old evidence',zeroblob(12),3,?2)`).run(
				scope.agentId,
				old,
			);
		}
		const header = {
			...head,
			requestId: "retain-tombstone",
			actor: { kind: "scheduler" },
			target,
			input: { cutoff: now, phase: "tombstones", page: { limit: 1, cursor: null } },
		} as const;
		expect(domainCall(handle, "memory.retentionPage", header)).toMatchObject({
			progress: { changed: 1, complete: true },
			tombstonesPurged: 1,
			embeddingsPurged: 1,
		});
		expect(db.prepare("SELECT id FROM memories ORDER BY id").all()).toEqual([{ id: "live" }, { id: "sibling" }]);
		expect(
			db
				.prepare(
					"SELECT memory_id,agent_id,project,content,json_extract(original_row_json,'$.deleted_at') deleted_at FROM memories_cold",
				)
				.get(),
		).toEqual({
			memory_id: "expired",
			agent_id: scope.agentId,
			project: scope.project,
			content: "old evidence",
			deleted_at: old,
		});
		for (const table of ["embeddings", "embeddings_staging"]) {
			expect(db.prepare(`SELECT id FROM ${table}`).all()).toEqual([]);
		}
	} finally {
		handle.close();
	}
});

test("native retention pages prune only expired terminal jobs in the requested agent scope", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const old = "2020-01-01T00:00:00.000Z";
		const parent = db.prepare(
			"INSERT INTO documents(id,source_type,agent_id,status,created_at,updated_at) VALUES (?,'text',?,'done',?,?)",
		);
		parent.run("owned", scope.agentId, old, old);
		parent.run("foreign-doc", "other", old, old);
		const memory = db.prepare(`INSERT INTO memory_jobs
			(id,document_id,job_type,status,created_at,updated_at,completed_at,failed_at)
			VALUES (?,?,'document_ingest',?,?,?,?,?)`);
		memory.run("a", "owned", "completed", old, old, old, null);
		memory.run("b", "owned", "completed", old, old, old, null);
		memory.run("c", "owned", "dead", old, old, null, old);
		memory.run("fresh", "owned", "completed", now, now, now, null);
		memory.run("foreign", "foreign-doc", "completed", old, old, old, null);
		memory.run("orphan-document", "missing", "completed", old, old, old, null);
		db.prepare(`INSERT INTO memory_jobs (id,memory_id,job_type,status,created_at,updated_at,completed_at,payload)
			VALUES ('orphan-memory','missing','prospective_index','completed',?1,?1,?1,?2),
			       ('orphan-null',NULL,'extract','completed',?1,?1,?1,?2)`).run(old, '{"content":"old evidence"}');
		const capture = db.prepare(`INSERT INTO transcript_capture_jobs
			(id,agent_id,harness,session_key,session_id,transcript,captured_at,created_at,updated_at,status,completed_at)
			VALUES (?,?,'codex','s','s','',?,?,?,?,?)`);
		capture.run("completed", scope.agentId, old, old, old, "completed", old);
		capture.run("dead", scope.agentId, old, old, old, "dead", null);
		capture.run("dropped", scope.agentId, old, old, old, "dropped", null);
		capture.run("pending", scope.agentId, old, old, old, "pending", null);
		capture.run("foreign", "other", old, old, old, "dead", null);
		const run = (
			requestId: string,
			phase: "completed_jobs" | "dead_jobs" | "completed_captures" | "dead_captures",
			cursor: string | null = null,
		) =>
			domainCall(handle, "memory.retentionPage", {
				...head,
				requestId,
				actor: { kind: "scheduler" },
				target: {
					kind: "agent",
					scope: { ...scope, project: null, sessionKey: phase.endsWith("_captures") ? "s" : null },
				},
				input: { cutoff: now, phase, page: { limit: 1, cursor } },
			});
		const first = run("retention-1", "completed_jobs");
		expect(first).toEqual({ progress: { changed: 1, cursor: "a", complete: false }, completedJobsPurged: 1 });
		expect(run("retention-1", "completed_jobs")).toEqual(first);
		expect(run("retention-2", "completed_jobs", first.progress.cursor)).toMatchObject({
			progress: { changed: 1, cursor: null, complete: true },
		});
		expect(run("retention-3", "dead_jobs").deadJobsPurged).toBe(1);
		expect(run("retention-4", "completed_captures").completedTranscriptCaptureJobsPurged).toBe(1);
		const dead = run("retention-5", "dead_captures");
		expect(dead.completedTranscriptCaptureJobsPurged).toBeUndefined();
		expect(dead.deadTranscriptCaptureJobsPurged).toBe(1);
		expect(run("retention-6", "dead_captures", dead.progress.cursor).deadTranscriptCaptureJobsPurged).toBe(1);
		const orphans = [{ id: "orphan-document" }, { id: "orphan-memory" }, { id: "orphan-null" }];
		const remaining = [{ id: "foreign" }, { id: "fresh" }];
		const jobIds = () => db.prepare("SELECT id FROM memory_jobs ORDER BY id").all();
		expect(jobIds()).toEqual([...remaining, ...orphans]);
		expect(
			domainCall(handle, "memory.retentionPage", {
				...head,
				requestId: "retain-workspace-orphans",
				actor: { kind: "scheduler" },
				target: { kind: "workspace" },
				input: { cutoff: now, phase: "completed_jobs", page: { limit: 4, cursor: null } },
			}),
		).toEqual({ progress: { changed: 4, cursor: null, complete: true }, completedJobsPurged: 4 });
		expect(jobIds()).toEqual([{ id: "fresh" }]);
		expect(db.prepare("SELECT id FROM transcript_capture_jobs ORDER BY id").all()).toEqual([
			{ id: "foreign" },
			{ id: "pending" },
		]);
	} finally {
		handle.close();
	}
});

test("native document deletion tombstones only its last scoped reference and revokes the lease", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare("INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'isolated',?,?)").run(
			scope.agentId,
			scope.agentId,
			now,
			now,
		);
		for (const id of ["delete-me", "keep-live"]) {
			db.prepare(
				"INSERT INTO documents(id,source_type,raw_content,status,agent_id,project,created_at,updated_at) VALUES (?,'text','text','queued',?,?,?,?)",
			).run(id, scope.agentId, scope.project, now, now);
		}
		db.prepare(
			"INSERT INTO memory_jobs(id,document_id,job_type,status,max_attempts,created_at,updated_at) VALUES ('delete-job','delete-me','document_ingest','pending',2,?,?)",
		).run(now, now);
		for (const [id, project] of [
			["exclusive", scope.project],
			["shared", scope.project],
			["other-project", "project-b"],
		]) {
			db.prepare(
				"INSERT INTO memories(id,type,content,agent_id,project,created_at,updated_at,visibility) VALUES (?,'document_chunk','text',?,?,?,?,'private')",
			).run(id, scope.agentId, project, now, now);
			db.prepare("INSERT INTO document_memories(document_id,memory_id,chunk_index) VALUES ('delete-me',?,0)").run(id);
		}
		db.prepare(
			"INSERT INTO document_memories(document_id,memory_id,chunk_index) VALUES ('keep-live','shared',0)",
		).run();
		const grant = domainCall(handle, "job.leaseDocument", {
			...head,
			requestId: "pre-delete-lease",
			actor: { kind: "scheduler" },
			target,
			input: { lease: { token: "old-token", expiresAt } },
		});
		if (!grant) throw new Error("Expected document lease");
		const scopedPrincipal: IsolationPrincipal = {
			kind: "legacy",
			credential: { kind: "token", id: "document-project-key" },
			role: "admin",
			permissions: ["documents"],
			boundAgentId: scope.agentId,
			allowedProjects: ["project-a"],
		};
		const deletion = {
			...head,
			requestId: "delete-one",
			actor: { kind: "principal", principal: scopedPrincipal } as const,
			target,
			input: { documentId: "delete-me", changedBy: "document-api", reason: "fixture" },
		};
		expect(() =>
			domainCall(handle, "job.deleteDocument", {
				...deletion,
				target: { kind: "agent", scope: { ...scope, project: "project-b" } },
			}),
		).toThrow();
		expect(domainCall(handle, "job.deleteDocument", deletion)).toEqual({ changed: 1 });
		expect(domainCall(handle, "job.deleteDocument", deletion)).toEqual({ changed: 1 });
		expect(db.prepare("SELECT id,is_deleted,version FROM memories ORDER BY id").all()).toEqual([
			{ id: "exclusive", is_deleted: 1, version: 2 },
			{ id: "other-project", is_deleted: 0, version: 1 },
			{ id: "shared", is_deleted: 0, version: 1 },
		]);
		expect(db.prepare("SELECT memory_id,event,changed_by,reason FROM memory_history").all()).toEqual([
			{ memory_id: "exclusive", event: "deleted", changed_by: "document-api", reason: "Document deleted: fixture" },
		]);
		expect(
			db
				.prepare("SELECT status,lease_token,lease_expires_at,lease_generation FROM memory_jobs WHERE id='delete-job'")
				.get(),
		).toEqual({ status: "completed", lease_token: null, lease_expires_at: null, lease_generation: 2 });
		expect(() =>
			domainCall(handle, "job.advanceDocument", {
				...head,
				requestId: "late-after-delete",
				target,
				actor: { kind: "continuation", continuation: { kind: "document", lease: grant.lease } },
				input: { stage: { kind: "extracting" } },
			}),
		).toThrow();
	} finally {
		handle.close();
	}
});

test("a project-listed key deletes a projectless document chunk and keeps one outside its list", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO api_keys(id,prefix,name,key_hash,role,scope_json,permissions_json,allowed_projects_json,created_at)
			VALUES ('listed-key','listed','Listed','hash','admin','{}','[]','["project-a"]',?)`).run(now);
		db.prepare(`INSERT INTO documents(id,source_type,raw_content,status,agent_id,project,created_at,updated_at)
			VALUES ('delete-me','text','text','done',?,'project-a',?,?)`).run(scope.agentId, now, now);
		for (const [id, project] of [
			["listed", "project-a"],
			["projectless", null],
			["foreign", "project-b"],
		]) {
			db.prepare(`INSERT INTO memories(id,type,content,agent_id,project,created_at,updated_at)
				VALUES (?,'document_chunk','text',?,?,?,?)`).run(id, scope.agentId, project, now, now);
			db.prepare("INSERT INTO document_memories(document_id,memory_id,chunk_index) VALUES ('delete-me',?,0)").run(id);
		}
		expect(
			domainCall(handle, "job.deleteDocument", {
				...head,
				requestId: "listed-delete",
				actor: {
					kind: "principal",
					principal: {
						kind: "legacy",
						credential: { kind: "api_key", id: "listed-key" },
						role: "admin",
						permissions: ["documents"],
						boundAgentId: null,
						allowedProjects: null,
					},
				},
				target,
				input: { documentId: "delete-me", changedBy: "document-api", reason: "fixture" },
			}),
		).toEqual({ changed: 2 });
		expect(db.prepare("SELECT id FROM memories WHERE is_deleted=0").all()).toEqual([{ id: "foreign" }]);
	} finally {
		handle.close();
	}
});

test("project-bound authority cannot purge a projectless document and its job", () => {
	const now = "2026-12-27T00:00:00.000Z";
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.prepare(
			"INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES ('worker-agent','Worker','isolated',?,?)",
		).run(now, now);
		db.prepare(
			"INSERT INTO documents(id,source_type,agent_id,status,created_at,updated_at) VALUES ('doc','text','worker-agent','queued',?,?)",
		).run(now, now);
		db.prepare(
			"INSERT INTO memory_jobs(id,document_id,job_type,status,created_at,updated_at) VALUES ('job','doc','document_ingest','pending',?,?)",
		).run(now, now);
		const run = (principal: IsolationPrincipal) =>
			db
				.transaction(() =>
					domainParentCall(
						db,
						"job.purgeDocument",
						{
							requestId: "purge-projectless",
							now,
							deadlineMs: 1000,
							actor: { kind: "principal", principal },
							target: {
								kind: "agent",
								scope: { agentId: "worker-agent", project: null, compartmentId: null, sessionKey: null },
							},
						},
						{ documentId: "doc", generation: 0, page: { limit: 10, cursor: null } },
					),
				)
				.immediate();
		expect(() =>
			run({
				kind: "legacy",
				credential: { kind: "token", id: "bound-admin" },
				role: "admin",
				permissions: ["connectors"],
				boundAgentId: "worker-agent",
				allowedProjects: ["project-a"],
			}),
		).toThrow(expect.objectContaining({ code: "project_not_permitted" }));
		expect(db.prepare("SELECT id FROM memory_jobs").all()).toEqual([{ id: "job" }]);
		expect(run({ kind: "local" })).toEqual({ changed: 1, cursor: null, complete: true });
	} finally {
		handle.close();
	}
});

test("document purge removes the fenced parent and cannot race a newer worker", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare("INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'isolated',?,?)").run(
			scope.agentId,
			scope.agentId,
			now,
			now,
		);
		db.prepare(
			"INSERT INTO documents(id,source_type,agent_id,project,status,created_at,updated_at) VALUES('purge-doc','text',?,?,'queued',?,?)",
		).run(scope.agentId, scope.project, now, now);
		db.prepare(
			"INSERT INTO memory_jobs(id,document_id,job_type,status,max_attempts,created_at,updated_at) VALUES('purge-job','purge-doc','document_ingest','pending',2,?,?)",
		).run(now, now);
		const grant = domainCall(handle, "job.leaseDocument", {
			...head,
			requestId: "purge-lease",
			target,
			actor: { kind: "scheduler" },
			input: { lease: { token: "purge-token", expiresAt } },
		});
		if (!grant) throw new Error("expected leased document");
		const purge = (generation: number, project = scope.project) =>
			db
				.transaction(() =>
					domainParentCall(
						db,
						"job.purgeDocument",
						{
							...head,
							requestId: "purge-request",
							target: { kind: "agent", scope: { ...scope, project } },
							actor: { kind: "principal", principal },
						},
						{ documentId: "purge-doc", generation, page: { limit: 10, cursor: null } },
					),
				)
				.immediate();
		expect(() => purge(grant.lease.generation - 1)).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		expect(() => purge(grant.lease.generation, "wrong-project")).toThrow(
			expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
		);
		expect(db.prepare("SELECT count(*) n FROM memory_jobs WHERE document_id='purge-doc'").get()).toEqual({ n: 1 });
		expect(purge(grant.lease.generation)).toEqual({ changed: 1, cursor: null, complete: true });
		expect(db.prepare("SELECT count(*) n FROM memory_jobs WHERE document_id='purge-doc'").get()).toEqual({ n: 0 });
		expect(db.prepare("SELECT count(*) n FROM documents WHERE id='purge-doc'").get()).toEqual({ n: 0 });
		expect(() =>
			domainCall(handle, "job.advanceDocument", {
				...head,
				requestId: "purge-late",
				target,
				actor: { kind: "continuation", continuation: { kind: "document", lease: grant.lease } },
				input: { stage: { kind: "extracting" } },
			}),
		).toThrow();
	} finally {
		handle.close();
	}
});

test("operator repair requeues, cancels and archives only matching scoped jobs", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare("INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'isolated',?,?)").run(
			scope.agentId,
			scope.agentId,
			now,
			now,
		);
		for (const [id, project] of [
			["replace", scope.project],
			["terminal", scope.project],
			["foreign", "project-b"],
		]) {
			db.prepare(
				"INSERT INTO memories(id,type,content,agent_id,project,created_at,updated_at,visibility) VALUES (?,'fact','test',?,?,?,?,'private')",
			).run(id, scope.agentId, project, now, now);
			db.prepare(
				"INSERT INTO memory_jobs(id,memory_id,job_type,status,error,attempts,max_attempts,created_at,updated_at) VALUES (?,?,'prospective_index','dead','fixture failure',2,2,?,?)",
			).run(id, id, "2026-01-01T00:00:00.000Z", now);
		}
		const admin = { ...head, target, actor: { kind: "principal", principal } } as const;
		const filter = { ids: ["replace", "foreign"], errorPattern: "fixture" };
		const audit = { actor: "operator", actorType: "operator", reason: "repair fixture" } as const;
		const page = { limit: 10, cursor: null };
		expect(() =>
			domainCall(handle, "job.requeue", {
				...admin,
				requestId: "mismatched-repair-reader",
				input: {
					audit,
					page,
					filter: {
						...filter,
						readScope: {
							principal: {
								kind: "legacy",
								credential: { kind: "token", id: "other-operator" },
								role: "admin",
								permissions: ["admin", "recall"],
								boundAgentId: null,
								allowedProjects: null,
							},
							now,
							requestedReach: { kind: "own", agentId: scope.agentId },
							projects: null,
						},
					},
				},
			}),
		).toThrow("AUTHORITY_CHANGED: operation authority changed");
		expect(db.prepare("SELECT status FROM memory_jobs WHERE id='replace'").get()).toEqual({ status: "dead" });
		expect(
			domainCall(handle, "job.requeue", {
				...admin,
				requestId: "preview",
				input: { audit, page, filter: { ...filter, dryRun: true } },
			}),
		).toMatchObject({ affected: 0, totalMatching: 1, preview: ["replace"] });
		expect(db.prepare("SELECT count(*) n FROM memory_history").get()).toEqual({ n: 0 });
		expect(
			domainCall(handle, "job.requeue", {
				...admin,
				requestId: "preview-reader-project",
				target: { kind: "workspace" },
				input: {
					audit,
					page,
					filter: {
						...filter,
						dryRun: true,
						readScope: {
							principal,
							now,
							requestedReach: { kind: "own", agentId: scope.agentId },
							projects: ["project-b"],
						},
					},
				},
			}),
		).toMatchObject({ affected: 0, totalMatching: 1, preview: ["foreign"] });
		expect(
			domainCall(handle, "job.requeue", { ...admin, requestId: "requeue-operator", input: { audit, page, filter } }),
		).toMatchObject({ affected: 1, totalMatching: 1 });
		expect(
			db.prepare("SELECT status,attempts,max_attempts,lease_token FROM memory_jobs WHERE id='replace'").get(),
		).toEqual({ status: "pending", attempts: 0, max_attempts: 2, lease_token: null });
		const cancel = {
			...admin,
			requestId: "cancel-operator",
			input: { audit, page, filter: { ids: ["terminal", "foreign"] } },
		};
		expect(domainCall(handle, "job.cancel", cancel)).toMatchObject({ affected: 1, preview: ["memory_jobs:terminal"] });
		expect(domainCall(handle, "job.cancel", cancel)).toMatchObject({ affected: 1 });
		expect(
			domainCall(handle, "job.prune", { ...admin, requestId: "prune-operator", input: { audit, page } }),
		).toMatchObject({ affected: 1, preview: ["memory_jobs:terminal"] });
		expect(db.prepare("SELECT id,status FROM memory_jobs ORDER BY id").all()).toEqual([
			{ id: "foreign", status: "dead" },
			{ id: "replace", status: "pending" },
		]);
		expect(
			db
				.prepare(
					"SELECT source_id,status_before,json_extract(payload_json,'$.attempts') attempts FROM job_cancellations",
				)
				.all(),
		).toEqual([{ source_id: "terminal", status_before: "dead", attempts: 2 }]);
		expect(db.prepare("SELECT source_id,status FROM job_archive").all()).toEqual([
			{ source_id: "terminal", status: "cancelled" },
		]);
	} finally {
		handle.close();
	}
});

test("document startup recovery honors existing caps after reopen", () => {
	const root = mkdtempSync(join(tmpdir(), "document-lease-restart-"));
	const path = join(root, "memory.db");
	try {
		const before = open(path, { networkFilesystem: false, now });
		try {
			const db = before.connection();
			db.prepare("INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'isolated',?,?)").run(
				scope.agentId,
				scope.agentId,
				now,
				now,
			);
			for (const cap of [1, 2]) {
				const id = `interrupted-${cap}`;
				db.prepare(
					"INSERT INTO documents(id,source_type,raw_content,status,agent_id,project,created_at,updated_at) VALUES (?,'text','test','queued',?,?,?,?)",
				).run(id, scope.agentId, scope.project, now, now);
				db.prepare(
					"INSERT INTO memory_jobs(id,document_id,job_type,status,max_attempts,created_at,updated_at) VALUES (?,?,'document_ingest','pending',?,?,?)",
				).run(id, id, cap, now, now);
				const grant = domainCall(before, "job.leaseDocument", {
					...head,
					requestId: `lease-${id}`,
					actor: { kind: "scheduler" },
					target,
					input: { lease: { token: id, expiresAt } },
				});
				expect(grant).toMatchObject({ attempts: 1, attemptCap: cap });
			}
		} finally {
			before.close();
		}
		const later = "2026-12-27T00:02:00.000Z";
		const after = open(path, { networkFilesystem: false, now: later });
		try {
			const step = maintenanceCall(after, "recovery.startupStep", {
				requestId: "recover-after-reopen",
				now: later,
				phase: "documents",
				limit: 10,
				principal: { kind: "workspaceMaintenance", operatorId: "startup-recovery", local: true },
				recoveryEpoch: after.epoch,
			});
			expect(step.affected).toBe(2);
			expect(
				after.connection().prepare("SELECT status, attempts, max_attempts FROM memory_jobs ORDER BY id").all(),
			).toEqual([
				{ status: "dead", attempts: 1, max_attempts: 1 },
				{ status: "pending", attempts: 1, max_attempts: 2 },
			]);
			const grant = domainCall(after, "job.leaseDocument", {
				...head,
				now: later,
				requestId: "resumed",
				actor: { kind: "scheduler" },
				target,
				input: { lease: { token: "new", expiresAt: "2026-12-27T00:03:00.000Z" } },
			});
			expect(grant).toMatchObject({ attempts: 2, attemptCap: 2, lease: { targetId: "interrupted-2", generation: 2 } });
		} finally {
			after.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("board projection deletion atomically removes recipient progress and fences stale work", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare("INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'shared',?,?)").run(
			scope.agentId,
			scope.agentId,
			now,
			now,
		);
		db.prepare(
			"INSERT INTO board_threads(id,topic_slug,title,author_agent_id,created_at,updated_at,last_post_at) VALUES ('t','topics','title',?,?,?,?)",
		).run(scope.agentId, now, now, now);
		db.prepare(
			"INSERT INTO board_posts(id,seq,thread_id,author_agent_id,body,created_at) VALUES ('post',1,'t',?,'post body',?)",
		).run(scope.agentId, now);
		const boardScope = { ...scope, project: null };
		const granted = domainCall(handle, "job.leaseBoardProjection", {
			...head,
			requestId: "board-lease",
			target: { kind: "agent", scope: boardScope },
			actor: { kind: "scheduler" },
			input: { lease: { token: "board", expiresAt } },
		});
		if (!granted) throw new Error("expected board projection lease");
		const apply = {
			...head,
			requestId: "apply",
			target: { kind: "agent", scope: boardScope } as const,
			actor: { kind: "continuation", continuation: { kind: "board", lease: granted.lease } } as const,
			input: { recipientAgentId: scope.agentId, artifact: granted.artifact },
		};
		expect(() =>
			domainCall(handle, "job.applyBoardRecipient", {
				...apply,
				input: { ...apply.input, recipientAgentId: "outsider" },
			}),
		).toThrow();
		expect(domainCall(handle, "job.applyBoardRecipient", apply).changed).toBe(1);
		expect(db.prepare("SELECT count(*) n FROM board_projection_recipients").get()).toEqual({ n: 1 });
		const deletion = {
			...head,
			requestId: "delete",
			target: apply.target,
			actor: { kind: "principal", principal } as const,
		};
		db.transaction(() => {
			expect(
				domainParentCall(db, "job.cancelBoardProjection", deletion, { threadId: "t", postIds: ["post"] }).changed,
			).toBe(1);
			db.prepare("DELETE FROM board_posts WHERE id = 'post'").run();
			db.prepare("DELETE FROM board_threads WHERE id = 't'").run();
		})();
		expect(() => domainCall(handle, "job.applyBoardRecipient", { ...apply, requestId: "late-apply" })).toThrow();
		expect(db.prepare("SELECT count(*) n FROM board_projection_recipients").get()).toEqual({ n: 0 });
		expect(db.prepare("SELECT count(*) n FROM memory_artifacts").get()).toEqual({ n: 0 });
	} finally {
		handle.close();
	}
});

test("board recovery after reopen projects only the remaining recipient", () => {
	const root = mkdtempSync(join(tmpdir(), "board-partial-restart-"));
	const path = join(root, "memory.db");
	const boardTarget = { kind: "agent", scope: { ...scope, project: null } } as const;
	const scheduler = { kind: "scheduler" } as const;
	const firstRecipient = "first-recipient";
	const later = "2026-12-27T00:02:00.000Z";
	try {
		const before = open(path, { networkFilesystem: false, now });
		try {
			const db = before.connection();
			for (const id of [scope.agentId, firstRecipient]) {
				db.prepare("INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'shared',?,?)").run(
					id,
					id,
					now,
					now,
				);
			}
			db.prepare(
				"INSERT INTO board_threads(id,topic_slug,title,author_agent_id,created_at,updated_at,last_post_at) VALUES ('t','topics','title',?,?,?,?)",
			).run(firstRecipient, now, now, now);
			db.prepare(
				"INSERT INTO board_posts(id,seq,thread_id,author_agent_id,body,created_at) VALUES ('post',1,'t',?,'post body',?)",
			).run(scope.agentId, now);
			const grant = domainCall(before, "job.leaseBoardProjection", {
				...head,
				requestId: "lease-before",
				target: boardTarget,
				actor: scheduler,
				input: { lease: { token: "before", expiresAt } },
			});
			if (!grant) throw new Error("expected first projection lease");
			expect(grant.recipients).toEqual([firstRecipient, scope.agentId]);
			const apply = {
				...head,
				requestId: "apply-before",
				target: boardTarget,
				actor: { kind: "continuation", continuation: { kind: "board", lease: grant.lease } } as const,
				input: { recipientAgentId: firstRecipient, artifact: grant.artifact },
			};
			expect(domainCall(before, "job.applyBoardRecipient", apply).changed).toBe(1);
		} finally {
			before.close();
		}
		const after = open(path, { networkFilesystem: false, now: later });
		try {
			const recover = {
				...head,
				now: later,
				requestId: "recover-after",
				target: boardTarget,
				actor: scheduler,
				input: { page: { limit: 10, cursor: null } },
			};
			expect(
				domainCall(after, "job.recoverBoardProjections", {
					...recover,
					requestId: "wrong-project",
					target,
				}).changed,
			).toBe(0);
			expect(domainCall(after, "job.recoverBoardProjections", recover).changed).toBe(1);
			const grant = domainCall(after, "job.leaseBoardProjection", {
				...head,
				now: later,
				requestId: "lease-after",
				target: boardTarget,
				actor: scheduler,
				input: { lease: { token: "after", expiresAt: "2026-12-27T00:03:00.000Z" } },
			});
			if (!grant) throw new Error("expected recovered projection lease");
			expect(grant.lease.generation).toBe(2);
			expect(grant.recipients).toEqual([scope.agentId]);
			const continuation = {
				...head,
				now: later,
				target: boardTarget,
				actor: { kind: "continuation", continuation: { kind: "board", lease: grant.lease } } as const,
			};
			expect(
				domainCall(after, "job.applyBoardRecipient", {
					...continuation,
					requestId: "apply-after",
					input: { recipientAgentId: scope.agentId, artifact: grant.artifact },
				}).changed,
			).toBe(1);
			expect(
				domainCall(after, "job.settleBoardProjection", {
					...continuation,
					requestId: "settle-after",
					input: { outcome: { kind: "completed" } },
				}).status,
			).toBe("completed");
			expect(
				after
					.connection()
					.prepare("SELECT agent_id, count(*) AS count FROM memory_artifacts GROUP BY agent_id ORDER BY agent_id")
					.all(),
			).toEqual([
				{ agent_id: firstRecipient, count: 1 },
				{ agent_id: scope.agentId, count: 1 },
			]);
		} finally {
			after.close();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("expired prospective hint leases cannot settle after reallocation", () => {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		db.prepare("INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'isolated',?,?)").run(
			scope.agentId,
			scope.agentId,
			now,
			now,
		);
		db.prepare(
			"INSERT INTO memories(id,type,content,agent_id,project,created_at,updated_at,visibility) VALUES ('memory','fact','fact to index',?,?,?,?,'private')",
		).run(scope.agentId, scope.project, now, now);
		const enqueue = {
			...head,
			requestId: "enqueue",
			actor: { kind: "principal", principal } as const,
			target,
			input: { memory: { id: "memory", version: 1 }, attemptCap: 3 },
		};
		const job = domainCall(handle, "job.enqueueHints", enqueue);
		expect(domainCall(handle, "job.enqueueHints", enqueue)).toEqual(job);
		const scheduler = { kind: "scheduler" } as const;
		const lease = domainCall(handle, "job.leaseHints", {
			...head,
			requestId: "lease-1",
			target,
			actor: scheduler,
			input: { lease: { token: "one", expiresAt } },
		});
		if (!lease) throw new Error("expected first lease");
		const later = "2026-12-27T00:02:00.000Z";
		expect(
			domainCall(handle, "job.recoverHints", {
				...head,
				now: later,
				requestId: "recover",
				target,
				actor: scheduler,
				input: { page: { limit: 1, cursor: null } },
			}).changed,
		).toBe(1);
		const replacement = domainCall(handle, "job.leaseHints", {
			...head,
			now: later,
			requestId: "lease-2",
			target,
			actor: scheduler,
			input: { lease: { token: "two", expiresAt: "2026-12-27T00:03:00.000Z" } },
		});
		if (!replacement) throw new Error("expected replacement lease");
		const settlement = {
			...head,
			now: later,
			requestId: "settle",
			target,
			actor: { kind: "continuation", continuation: { kind: "hints", lease: replacement.lease } } as const,
			input: { hints: ["What fact should I remember?"] },
		};
		expect(() =>
			domainCall(handle, "job.settleHints", {
				...settlement,
				actor: { kind: "continuation", continuation: { kind: "hints", lease: lease.lease } },
			}),
		).toThrow();
		expect(db.prepare("SELECT hint FROM memory_hints").all()).toEqual([]);
		const result = domainCall(handle, "job.settleHints", settlement);
		expect(result.status).toBe("completed");
		expect(domainCall(handle, "job.settleHints", settlement)).toEqual(result);
		expect(db.prepare("SELECT hint, agent_id FROM memory_hints").all()).toEqual([
			{ hint: "What fact should I remember?", agent_id: scope.agentId },
		]);
	} finally {
		handle.close();
	}
});

test("document admission stores a legacy token's attribution and refuses another author", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const legacy = {
			kind: "legacy",
			credential: { kind: "token", id: "document-token" },
			authorUserId: "token-user",
			role: "agent",
			permissions: ["documents", "recall", "remember"],
			boundAgentId: scope.agentId,
			allowedProjects: null,
		} satisfies IsolationPrincipal;
		const admit = (id: string, userId: string) =>
			domainCall(handle, "job.admitDocument", {
				...head,
				requestId: id,
				target,
				actor: { kind: "principal", principal: legacy },
				input: {
					input: {
						id,
						source: { sourceType: "text", url: null, content: "stored text" },
						title: null,
						connectorId: null,
						contentType: "text/plain",
						metadataJson: null,
						author: { userId, credential: "token:document-token" },
						writeScope: { agentId: scope.agentId, sessionKey: null, sourceId: id },
						scope: {
							principal: legacy,
							now,
							requestedReach: { kind: "own", agentId: scope.agentId },
							projects: ["project-a"],
						},
						attemptCap: 1,
					},
				},
			});
		expect(() => admit("forged", "someone-else")).toThrow("AUTHORITY_CHANGED");
		expect(admit("doc", "token-user")).toMatchObject({ id: "doc", status: "queued" });
		expect(handle.connection().prepare("SELECT id,author_user_id FROM documents").all()).toEqual([
			{ id: "doc", author_user_id: "token-user" },
		]);
	} finally {
		handle.close();
	}
});

for (const cap of [1, 2, 3]) {
	test(`document admission and settlement honor the persisted attempt cap ${cap}`, () => {
		const handle = open(":memory:", { now, networkFilesystem: false });
		try {
			const db = handle.connection();
			db.prepare("INSERT INTO agents(id,name,read_policy,created_at,updated_at) VALUES (?,?,'isolated',?,?)").run(
				scope.agentId,
				scope.agentId,
				now,
				now,
			);
			const admission = {
				...head,
				requestId: "admit",
				target,
				actor: { kind: "principal", principal } as const,
				input: {
					input: {
						id: "doc",
						source: { sourceType: "text", url: null, content: "stored text" } as const,
						title: null,
						connectorId: null,
						contentType: "text/plain",
						metadataJson: null,
						author: { userId: null, credential: "local" },
						writeScope: { agentId: scope.agentId, sessionKey: null, sourceId: "doc" },
						scope: {
							principal,
							now,
							requestedReach: { kind: "own", agentId: scope.agentId } as const,
							projects: ["project-a"],
						},
						attemptCap: cap,
					},
				},
			};
			const admitted = domainCall(handle, "job.admitDocument", admission);
			expect(admitted).toMatchObject({ id: "doc", status: "queued", deduplicated: false });
			expect(domainCall(handle, "job.admitDocument", admission)).toEqual(admitted);
			expect(db.prepare("SELECT max_attempts FROM memory_jobs").get()).toEqual({ max_attempts: cap });

			for (let i = 1; i <= cap; i++) {
				const request = {
					...head,
					requestId: `lease-${i}`,
					target,
					actor: { kind: "scheduler" } as const,
					input: { lease: { token: `token-${i}`, expiresAt }, maxAttempts: 1 },
				};
				const granted = domainCall(handle, "job.leaseDocument", request);
				expect(granted).toMatchObject({ attempts: i, attemptCap: cap, scope });
				if (!granted) throw new Error("expected eligible document to be leased");
				expect(domainCall(handle, "job.leaseDocument", request)).toEqual(granted);
				const continuation = {
					kind: "continuation",
					continuation: { kind: "document", lease: granted.lease },
				} as const;
				if (i === 1) {
					const advancing = {
						...head,
						requestId: "advance",
						target,
						actor: continuation,
						input: { stage: { kind: "extracting" } as const },
					};
					expect(() =>
						domainCall(handle, "job.advanceDocument", {
							...advancing,
							target: { ...target, scope: { ...scope, agentId: "outsider" } },
						}),
					).toThrow();
					expect(domainCall(handle, "job.advanceDocument", advancing)).toEqual({ changed: 1 });
					expect(db.prepare("SELECT status FROM documents WHERE id = 'doc'").get()).toEqual({ status: "extracting" });
					const index = {
						...advancing,
						requestId: "indexing",
						input: {
							stage: {
								kind: "indexing",
								rawContent: "stored text",
								contentHash: createHash("sha256").update("stored text").digest("hex"),
								chunkCount: 1,
								fetchedTitle: "Fetched title",
							} as const,
						},
					};
					expect(domainCall(handle, "job.advanceDocument", index)).toEqual({ changed: 1 });
					expect(db.prepare("SELECT title FROM documents WHERE id = 'doc'").get()).toEqual({ title: "Fetched title" });
				}
				const settle = {
					...head,
					requestId: `fail-${i}`,
					target,
					actor: { kind: "continuation", continuation: { kind: "document", lease: granted.lease } } as const,
					input: { outcome: { kind: "failed", reason: "Empty content", permanent: false } as const },
				};
				expect(() =>
					domainCall(handle, "job.settleDocument", {
						...settle,
						target: { ...target, scope: { ...scope, project: "wrong" } },
					}),
				).toThrow();
				const result = domainCall(handle, "job.settleDocument", settle);
				expect(result.status).toBe(i === cap ? "dead" : "pending");
				expect(domainCall(handle, "job.settleDocument", settle)).toEqual(result);
			}
			expect(db.prepare("SELECT attempts, status FROM memory_jobs").get()).toEqual({ attempts: cap, status: "dead" });
		} finally {
			handle.close();
		}
	});
}
