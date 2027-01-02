import { expect, test } from "bun:test";
import { type DomainWriteHeader, domainCall, domainParentCall, open } from "@signet/core-binding";

const now = "2026-12-27T00:00:00.000Z";
const header = {
	requestId: "retry",
	now,
	deadlineMs: 1_000,
	actor: { kind: "principal", principal: { kind: "local" } },
	target: {
		kind: "agent",
		scope: { agentId: "capture-agent", project: "/repo", compartmentId: null, sessionKey: "session" },
	},
} satisfies DomainWriteHeader;
const projectToken: DomainWriteHeader["actor"] = {
	kind: "principal",
	principal: {
		kind: "legacy",
		credential: { kind: "token", id: "project-token" },
		role: "agent",
		permissions: ["forget"],
		boundAgentId: "capture-agent",
		allowedProjects: ["/repo"],
	},
};

test("capture purge follows the session across projects for an unrestricted caller", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO session_transcript_deletions(agent_id,session_key,watermark,project,phase)
			VALUES ('capture-agent','session',?,'/repo','cleanup')`).run(now);
		const insert = db.prepare(`INSERT INTO transcript_capture_jobs
			(id,agent_id,harness,project,session_key,session_id,transcript,source_identity,captured_at,created_at,updated_at)
			VALUES (?,?,'codex',?,'session','session','evidence',?,?,?,?)`);
		for (const [id, agent, project] of [
			["same", "capture-agent", "/repo"],
			["moved", "capture-agent", "/other"],
			["projectless", "capture-agent", null],
			["other-agent", "other", "/repo"],
		])
			insert.run(id, agent, project, id, now, now, now);
		const purge = db.transaction(() =>
			domainParentCall(db, "capture.purgeSession", header, {
				sessionKey: "session",
				generation: 1,
				page: { limit: 64, cursor: null },
			}),
		);
		expect(purge.immediate()).toEqual({ changed: 3, cursor: null, complete: true });
		expect(db.prepare("SELECT id FROM transcript_capture_jobs").all()).toEqual([{ id: "other-agent" }]);
	} finally {
		handle.close();
	}
});

test("capture purge pages delete both session aliases and journal audit files inside the parent transaction", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO session_transcript_deletions(agent_id,session_key,watermark,project,phase)
			VALUES ('capture-agent','session',?,'/repo','cleanup')`).run(now);
		const insert = db.prepare(`INSERT INTO transcript_capture_jobs
			(id,agent_id,harness,project,session_key,session_id,transcript,source_identity,captured_at,created_at,updated_at,audit_path)
			VALUES (?,?,'codex',?,?,?,'evidence',?,?,?,?,?)`);
		for (const [id, agent, project, session] of [
			["a", "capture-agent", "/repo", "session"],
			["b", "capture-agent", "/repo", "session:session"],
			["other-agent", "other", "/repo", "session"],
			["other-project", "capture-agent", "/other", "session"],
			["other-session", "capture-agent", "/repo", "different"],
		])
			insert.run(id, agent, project, session, session, id, now, now, now, `/audit/${id}`);
		const purge = (generation: number) =>
			domainParentCall(
				db,
				"capture.purgeSession",
				{ ...header, actor: projectToken },
				{
					sessionKey: "session",
					generation,
					page: { limit: 1, cursor: null },
				},
			);
		const audit = () => db.prepare("SELECT path FROM session_transcript_delete_files ORDER BY path").all();
		db.exec("BEGIN IMMEDIATE");
		expect(() => purge(2)).toThrow(/authority.changed/i);
		expect(purge(1)).toEqual({ changed: 1, cursor: null, complete: false });
		expect(audit()).toEqual([{ path: "/audit/a" }]);
		db.exec("ROLLBACK");
		expect(audit()).toEqual([]);
		db.exec("BEGIN IMMEDIATE");
		expect(purge(1)).toEqual({ changed: 1, cursor: null, complete: false });
		expect(purge(1)).toEqual({ changed: 1, cursor: null, complete: true });
		db.exec("COMMIT");
		expect(audit()).toEqual([{ path: "/audit/a" }, { path: "/audit/b" }]);
		expect(db.prepare("SELECT id FROM transcript_capture_jobs ORDER BY id").all()).toEqual([
			{ id: "other-agent" },
			{ id: "other-project" },
			{ id: "other-session" },
		]);
	} finally {
		handle.close();
	}
});

test("native quarantine repair previews and requeues only its exact scope", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		const insert = db.prepare(
			`INSERT INTO transcript_capture_jobs(id,agent_id,harness,project,session_id,session_key,transcript,status,captured_at,created_at,updated_at,error) VALUES (?,'capture-agent','codex',?,'session','session','evidence',?,?,?,?,'crash')`,
		);
		insert.run("matching", "/repo", "quarantined", now, now, now);
		insert.run("foreign", "/other", "quarantined", now, now, now);
		insert.run("dead", "/repo", "dead", now, now, now);
		const input = { page: { limit: 8, cursor: null }, dryRun: true, maxBatch: 8, errorPattern: "crash" };
		expect(domainCall(handle, "capture.requeueQuarantined", { ...header, requestId: "preview", input })).toMatchObject({
			affected: 0,
			preview: ["matching"],
			totalMatching: 1,
		});
		const readScope = {
			principal: { kind: "local" },
			requestedReach: { kind: "own", agentId: "capture-agent" },
			projects: ["/other"],
			now,
		} as const;
		expect(
			domainCall(handle, "capture.requeueQuarantined", {
				...header,
				requestId: "reader-denied",
				input: { ...input, readScope: { ...readScope, projects: [...readScope.projects] } },
			}),
		).toMatchObject({ affected: 0, preview: [], totalMatching: 0 });
		const apply = { ...header, requestId: "repair", input: { ...input, dryRun: false } };
		const repaired = domainCall(handle, "capture.requeueQuarantined", apply);
		expect(repaired).toMatchObject({ affected: 1, preview: [], totalMatching: 1 });
		expect(domainCall(handle, "capture.requeueQuarantined", apply)).toEqual(repaired);
		expect(db.prepare("SELECT id,status FROM transcript_capture_jobs ORDER BY id").all()).toEqual([
			{ id: "dead", status: "dead" },
			{ id: "foreign", status: "quarantined" },
			{ id: "matching", status: "pending" },
		]);
	} finally {
		handle.close();
	}
});

test("native speaker conflict removes the foreign turn but preserves its generation and stops at the project boundary", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.prepare(
			"INSERT INTO session_transcripts(agent_id,session_key,content,harness,project,speaker_user_id,created_at,updated_at) VALUES ('capture-agent','session','existing','codex','/repo','speaker',?,?)",
		).run(now, now);
		const raw = JSON.stringify({
			schema: "signet.live-turns.v1",
			author: { userId: null, credential: "local" },
			turns: [{ role: "user", content: "foreign" }],
		});
		db.prepare(
			"INSERT INTO transcript_capture_jobs(id,agent_id,harness,project,session_id,session_key,transcript,raw_transcript,source_identity,source_sha256,status,captured_at,created_at,updated_at) VALUES ('other','capture-agent','codex','/repo','session','session','foreign',?,'live-turns:other','original','pending',?,?,?)",
		).run(raw, now, now, now);
		const request = { ...header, requestId: "drop-speaker", input: { jobId: "other" } };
		expect(() =>
			domainCall(handle, "capture.dropConflictingTurn", {
				...request,
				target: { kind: "agent", scope: { ...header.target.scope, project: "/other" } },
			}),
		).toThrow();
		expect(domainCall(handle, "capture.dropConflictingTurn", request)).toBe("speaker_conflict");
		const row = db
			.prepare("SELECT transcript,raw_transcript,source_sha256 FROM transcript_capture_jobs WHERE id='other'")
			.get();
		expect(row).toMatchObject({ transcript: "", source_sha256: "original" });
		expect(row?.raw_transcript).not.toContain("foreign");
	} finally {
		handle.close();
	}
});

test("local prompts without a project inherit only their own transcript's project", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		const scope = { ...header.target.scope, project: null };
		const insert = db.prepare(
			"INSERT INTO session_transcripts(agent_id,session_key,content,harness,project,created_at,updated_at) VALUES (?,?,'existing','codex',?,?,?)",
		);
		insert.run(scope.agentId, "session", "/stored", now, now);
		insert.run("peer", "session", "/peer", now, now);
		insert.run("peer", "peer-only", "/peer", now, now);
		for (const [sessionKey, project, stored] of [
			["session", null, "/stored"],
			["session", "/explicit", "/explicit"],
			["peer-only", null, null],
		] as const) {
			const receipt = domainCall(handle, "capture.recordLivePrompt", {
				...header,
				requestId: `capture-project:${sessionKey}:${project}`,
				target: { kind: "agent", scope: { ...scope, sessionKey, project } },
				input: {
					input: {
						author: { userId: null, credential: "local" },
						basePath: "/scratch",
						harness: "codex",
						userMessage: "next",
					},
				},
			});
			if (!receipt) throw new Error("Expected an admitted prompt");
			expect(db.prepare("SELECT agent_id,project FROM transcript_capture_jobs WHERE id=?").get(receipt.id)).toEqual({
				agent_id: scope.agentId,
				project: stored,
			});
		}
	} finally {
		handle.close();
	}
});

test("a capture plan with no speaker conflict writes no receipt", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		const admitted = domainCall(handle, "capture.recordLivePrompt", {
			...header,
			requestId: "prompt-before-plan",
			input: {
				input: {
					author: { userId: null, credential: "local" },
					basePath: "/scratch",
					harness: "codex",
					userMessage: "question",
				},
			},
		});
		const grant = domainCall(handle, "capture.lease", {
			...header,
			requestId: "lease-before-plan",
			actor: { kind: "scheduler" },
			input: { lease: { token: "plan-lease", expiresAt: "2026-12-27T00:01:00.000Z" } },
		});
		if (!grant || !admitted) throw new Error("Prompt and lease required");
		const { lease, lifecycleToken, scope, source } = grant;
		const plan = {
			...header,
			requestId: "plan",
			actor: { kind: "continuation", continuation: { kind: "capture", lease, lifecycleToken, source } },
			target: { kind: "agent", scope },
			input: { jobId: admitted.id },
		} as const;
		expect(domainCall(handle, "capture.dropConflictingTurn", plan)).toBeNull();
		const receipts = db.prepare("SELECT op FROM core_request_results WHERE request_id='plan'");
		expect(receipts.all()).toEqual([]);
		expect(db.prepare("SELECT transcript FROM transcript_capture_jobs WHERE id=?").get(admitted.id)).toEqual({
			transcript: "User: question",
		});
		db.prepare(
			"INSERT INTO session_transcripts(agent_id,session_key,content,harness,project,speaker_user_id,created_at,updated_at) VALUES ('capture-agent','session','existing','codex','/repo','speaker',?,?)",
		).run(now, now);
		expect(domainCall(handle, "capture.dropConflictingTurn", plan)).toBe("speaker_conflict");
		expect(domainCall(handle, "capture.dropConflictingTurn", plan)).toBe("speaker_conflict");
		expect(receipts.all()).toEqual([{ op: "capture.dropConflictingTurn" }]);
		expect(db.prepare("SELECT transcript FROM transcript_capture_jobs WHERE id=?").get(admitted.id)).toEqual({
			transcript: "",
		});
	} finally {
		handle.close();
	}
});

test("native prompt admission persists evidence before returning and replays once", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		const request = {
			...header,
			requestId: "prompt",
			input: {
				input: {
					author: { userId: null, credential: "local" },
					basePath: "/scratch",
					harness: "codex",
					userMessage: "question",
					lastAssistantMessage: "answer",
				},
			},
		};
		const result = domainCall(handle, "capture.recordLivePrompt", request);
		expect(result?.captured).toBe("pending");
		expect(domainCall(handle, "capture.recordLivePrompt", request)).toEqual(result);
		expect(db.prepare("SELECT project,session_key,status,transcript FROM transcript_capture_jobs").all()).toEqual([
			{ project: "/repo", session_key: "session", status: "pending", transcript: "Assistant: answer\nUser: question" },
		]);
		db.prepare(
			"INSERT INTO session_transcript_deletions(agent_id,session_key,watermark,phase,blocked) VALUES ('capture-agent','session',?,'files',1)",
		).run(now);
		expect(domainCall(handle, "capture.recordLivePrompt", { ...request, requestId: "blocked" })).toBeNull();
	} finally {
		handle.close();
	}
});

test("live capture stores a legacy token's attribution and refuses another author", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const record = (requestId: string, userId: string) =>
			domainCall(handle, "capture.recordLivePrompt", {
				...header,
				requestId,
				actor: {
					kind: "principal",
					principal: {
						kind: "legacy",
						credential: { kind: "token", id: "capture-token" },
						authorUserId: "token-user",
						role: "agent",
						permissions: ["remember"],
						boundAgentId: "capture-agent",
						allowedProjects: null,
					},
				},
				input: {
					input: {
						author: { userId, credential: "token:capture-token" },
						basePath: "/scratch",
						harness: "codex",
						userMessage: "question",
					},
				},
			});
		expect(() => record("forged", "someone-else")).toThrow("permission");
		expect(record("prompt", "token-user")?.captured).toBe("pending");
		expect(handle.connection().prepare("SELECT transcript FROM transcript_capture_jobs").all()).toEqual([
			{ transcript: "User: question" },
		]);
	} finally {
		handle.close();
	}
});

test("native promotion admits deferred live work ahead of newer turns", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO transcript_capture_jobs(id,agent_id,harness,project,session_id,session_key,transcript,source_identity,status,captured_at,created_at,updated_at)
			VALUES ('deferred','capture-agent','codex','/repo','session','session','evidence','live-turns:deferred','deferred',?,?,?)`).run(
			now,
			now,
			now,
		);
		domainCall(handle, "capture.promote", {
			...header,
			requestId: "promote",
			actor: { kind: "scheduler" },
			target: { kind: "workspace" },
			input: { page: { limit: 32, cursor: null } },
		});
		expect(db.prepare("SELECT status FROM transcript_capture_jobs WHERE id='deferred'").get()).toEqual({
			status: "pending",
		});
	} finally {
		handle.close();
	}
});

test("a scheduler lease promotes deferred work in the same durable operation", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO transcript_capture_jobs(id,agent_id,harness,project,session_id,session_key,transcript,source_identity,status,captured_at,created_at,updated_at)
			VALUES ('deferred-lease','capture-agent','codex','/repo','session','session','evidence','live-turns:deferred-lease','deferred',?,?,?)`).run(
			now,
			now,
			now,
		);
		const request = {
			...header,
			requestId: "promote-and-lease",
			actor: { kind: "scheduler" } as const,
			input: { lease: { token: "promote-and-lease", expiresAt: "2026-12-27T00:01:00.000Z" } },
		};
		expect(domainCall(handle, "capture.lease", request)?.lease.jobId).toBe("deferred-lease");
		expect(domainCall(handle, "capture.lease", request)?.lease.jobId).toBe("deferred-lease");
		expect(db.prepare("SELECT status,attempts FROM transcript_capture_jobs").get()).toEqual({
			status: "processing",
			attempts: 1,
		});
		expect(db.prepare("SELECT op FROM core_request_results ORDER BY op").all()).toEqual([{ op: "capture.lease" }]);
	} finally {
		handle.close();
	}
});

test("native index scheduling coalesces with an answered deadline", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		const input = { activityAt: now, harness: "codex", answered: false };
		domainCall(handle, "capture.scheduleLiveIndex", { ...header, requestId: "index-1", input });
		domainCall(handle, "capture.scheduleLiveIndex", {
			...header,
			requestId: "index-2",
			input: { ...input, answered: true },
		});
		expect(db.prepare("SELECT project,session_key,status,ended_at FROM transcript_capture_jobs").all()).toEqual([
			{ project: "/repo", session_key: "session", status: "pending", ended_at: now },
		]);
	} finally {
		handle.close();
	}
});

test("native live commit schedules the index before removing its intent", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.core("shards.fts_prepare_writer", {});
		db.prepare(`INSERT INTO transcript_capture_jobs(id,agent_id,harness,project,session_id,session_key,transcript,source_identity,status,captured_at,created_at,updated_at,lease_token,lease_generation,lease_expires_at,lifecycle_token)
			VALUES ('commit','capture-agent','codex','/repo','session','session','User: question','live-turns:commit','processing',?,?,?,'token',1,'2026-12-27T00:05:00.000Z','life')`).run(
			now,
			now,
			now,
		);
		const target = { agentId: "capture-agent", sessionKey: "session", project: "/repo", harness: "codex" };
		const commitHeader = {
			...header,
			requestId: "commit",
			actor: {
				kind: "continuation",
				continuation: {
					kind: "capture",
					lease: { jobId: "commit", leaseToken: "token", generation: 1, targetId: "live-turns:commit" },
					lifecycleToken: "life",
					source: { sourceSha256: null, sourceSizeBytes: null, sourceMtimeMs: null },
				},
			},
		} satisfies DomainWriteHeader;
		const index = { ...target, answered: false };
		const author = { userId: null, credential: "local" };
		const result = db
			.transaction(() => {
				const opened = domainParentCall(db, "capture.openLiveTurn", commitHeader, {
					target: index,
					transcript: "User: question",
					author,
					stores: true,
					contentDigest: "one",
				});
				expect(opened).toEqual({ dropped: false, author, project: "/repo", capturedAt: now });
				expect(domainParentCall(db, "capture.replayLiveTurn", commitHeader, { contentDigest: "one" })).toBeNull();
				expect(() =>
					domainParentCall(db, "capture.openLiveTurn", commitHeader, {
						target: index,
						transcript: "User: another",
						author,
						stores: true,
						contentDigest: "one",
					}),
				).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
				return domainParentCall(db, "capture.commitLiveTurn", commitHeader, { target: index, contentDigest: "one" });
			})
			.immediate();
		expect(result).toBe(0);
		const replay = (header: DomainWriteHeader = commitHeader, contentDigest = "one") =>
			db.transaction(() => domainParentCall(db, "capture.replayLiveTurn", header, { contentDigest })).immediate();
		const refused = expect.objectContaining({ code: "AUTHORITY_CHANGED" });
		expect(replay()).toEqual({ dropped: false });
		expect(replay()).toEqual({ dropped: false });
		expect(() => replay(commitHeader, "another")).toThrow(expect.objectContaining({ code: "REQUEST_ID_CONFLICT" }));
		expect(() => replay({ ...commitHeader, requestId: "another" })).toThrow(refused);
		expect(() =>
			replay({ ...commitHeader, target: { kind: "agent", scope: { ...header.target.scope, agentId: "sibling" } } }),
		).toThrow(expect.objectContaining({ code: "REQUEST_ID_CONFLICT" }));
		expect(db.prepare("SELECT source_identity FROM transcript_capture_jobs").all()).toEqual([
			{ source_identity: "live-index:session" },
		]);
		db.prepare(
			"INSERT INTO session_transcript_deletions(agent_id,session_key,generation,watermark) VALUES ('capture-agent','session',2,?)",
		).run(now);
		expect(() => replay()).toThrow(refused);
	} finally {
		handle.close();
	}
});

test.each([
	["local", "assistant", null],
	["local", "user", null],
	["local", "user", now],
	["token:bound", "assistant", null],
	["token:bound", "user", null],
] as const)("project changes follow the persisted authority (%s %s, completed %s)", (credential, role, completed) => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.prepare(
			"INSERT INTO session_transcripts(agent_id,session_key,content,harness,project,created_at,updated_at,completed_at) VALUES ('capture-agent','session','User: first','codex','/old',?,?,?)",
		).run(now, now, completed);
		const transcript = `${role === "user" ? "User" : "Assistant"}: next`;
		const raw = JSON.stringify({
			author: { userId: null, credential },
			turns: [{ role, content: "next" }],
		});
		db.prepare(`INSERT INTO transcript_capture_jobs(id,agent_id,harness,project,session_id,session_key,transcript,raw_transcript,source_identity,status,captured_at,created_at,updated_at,lease_token,lease_generation,lease_expires_at,lifecycle_token)
			VALUES ('stop','capture-agent','codex','/repo','session','session',?,?,'live-turns:stop','processing',?,?,?,'token',1,'2026-12-27T00:05:00.000Z','life')`).run(
			transcript,
			raw,
			now,
			now,
			now,
		);
		const target = { agentId: "capture-agent", sessionKey: "session", project: "/repo", harness: "codex" };
		const stopHeader = {
			...header,
			requestId: "stop-project",
			actor: {
				kind: "continuation",
				continuation: {
					kind: "capture",
					lease: { jobId: "stop", leaseToken: "token", generation: 1, targetId: "live-turns:stop" },
					lifecycleToken: "life",
					source: { sourceSha256: null, sourceSizeBytes: null, sourceMtimeMs: null },
				},
			},
		} satisfies DomainWriteHeader;
		const commit = () =>
			db
				.transaction(() =>
					domainParentCall(db, "capture.openLiveTurn", stopHeader, {
						target: { ...target, answered: role === "assistant" },
						transcript,
						author: { userId: null, credential: "local" },
						stores: true,
						contentDigest: "one",
					}),
				)
				.immediate();
		if (credential === "local") expect(commit()).toMatchObject({ dropped: false, project: "/repo" });
		else expect(commit).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		expect(db.prepare("SELECT project,completed_at FROM session_transcripts").get()).toEqual({
			project: "/old",
			completed_at: completed,
		});
	} finally {
		handle.close();
	}
});

test("native upload reconciliation releases completed storage without changing unrelated receipts", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO transcript_capture_jobs(id,agent_id,harness,project,session_id,session_key,transcript,status,captured_at,created_at,updated_at)
			VALUES ('done','capture-agent','codex','/repo','session','session','','completed',?,?,?)`).run(now, now, now);
		const insert =
			db.prepare(`INSERT INTO hook_transcript_uploads(id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,result_json)
			VALUES (?,?, 'principal','local','local','codex','session',?,4,json_object('queued',json('true'),'transcriptCaptureJobId','done'))`);
		insert.run("upload", "capture-agent", "a".repeat(64));
		insert.run("other", "other-agent", "a".repeat(64));
		db.exec("UPDATE hook_transcript_uploads SET storage_state='consumed'");
		const settled = domainCall(handle, "capture.settleUpload", {
			...header,
			requestId: "upload-settle",
			actor: { kind: "scheduler" },
			input: { page: { limit: 16, cursor: null } },
		});
		expect(settled.changed).toBe(1);
		expect(db.prepare("SELECT id FROM hook_transcript_uploads ORDER BY id").all()).toEqual([{ id: "other" }]);
		expect(db.prepare("SELECT id FROM hook_transcript_receipts ORDER BY id").all()).toEqual([
			{ id: "other" },
			{ id: "upload" },
		]);
	} finally {
		handle.close();
	}
});

test("terminal failure and upload receipt change commit together", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO transcript_capture_jobs(id,agent_id,harness,project,session_id,session_key,transcript,source_identity,status,captured_at,created_at,updated_at,lease_token,lease_generation,lease_expires_at,lifecycle_token)
			VALUES ('failing','capture-agent','codex','/repo','session','session','evidence','snapshot','processing',?,?,?,'token',1,'2026-12-27T00:05:00.000Z','life')`).run(
			now,
			now,
			now,
		);
		db.prepare(`INSERT INTO hook_transcript_receipts(id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,size_bytes,result_json)
			VALUES ('receipt','capture-agent','principal','local','local','codex','session',?,4,json_object('queued',json('true'),'transcriptCaptureJobId','failing'))`).run(
			"a".repeat(64),
		);
		const run = () =>
			domainCall(handle, "capture.fail", {
				...header,
				requestId: "fail-with-receipt",
				actor: {
					kind: "continuation",
					continuation: {
						kind: "capture",
						lease: { jobId: "failing", leaseToken: "token", generation: 1, targetId: "snapshot" },
						source: { sourceSha256: null, sourceMtimeMs: null, sourceSizeBytes: null },
						lifecycleToken: "life",
					},
				},
				input: { error: "terminal failure", terminal: true },
			});
		db.exec(
			"CREATE TRIGGER reject_receipt BEFORE UPDATE OF result_json ON hook_transcript_receipts BEGIN SELECT RAISE(ABORT,'receipt refused'); END",
		);
		expect(run).toThrow();
		expect(db.prepare("SELECT status,lease_token FROM transcript_capture_jobs").get()).toEqual({
			status: "processing",
			lease_token: "token",
		});
		expect(
			db.prepare("SELECT json_extract(result_json,'$.queued') AS queued FROM hook_transcript_receipts").get(),
		).toEqual({ queued: 1 });
		db.exec("DROP TRIGGER reject_receipt");
		expect(run()).toBe(1);
		expect(run()).toBe(1);
		expect(db.prepare("SELECT status FROM transcript_capture_jobs").get()).toEqual({ status: "dead" });
		expect(
			db.prepare("SELECT json_extract(result_json,'$.captureFailed') AS failed FROM hook_transcript_receipts").get(),
		).toEqual({ failed: 1 });
	} finally {
		handle.close();
	}
});

test("native enqueue coalesces identical source generations without rearming a dead capture", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		const prepared = {
			input: {
				agentId: "capture-agent",
				harness: "codex",
				sessionKey: "session",
				sessionId: "session",
				project: "/repo",
				transcript: "User: original",
				basePath: "/scratch",
				workspaceRoots: ["/scratch"],
				capturedAt: now,
				endedAt: now,
			},
			source: null,
			sourceIdentity: "session:session",
			sourceSha256: "original",
			id: "plain",
			createdAt: now,
			maxAttempts: 5,
			comparison: null,
		};
		const enqueue = (requestId: string, sourceSha256: string) =>
			domainCall(handle, "capture.enqueue", {
				...header,
				requestId,
				input: { prepared: { ...prepared, sourceSha256 } },
			});
		expect(enqueue("enqueue", "original")).toBe("plain");
		expect(enqueue("repeat-enqueue", "original")).toBe("plain");
		db.exec("UPDATE transcript_capture_jobs SET status='dead',error='operator must inspect'");
		expect(enqueue("new-generation", "changed")).toBe("plain");
		expect(db.prepare("SELECT id,status,error,source_sha256 FROM transcript_capture_jobs").all()).toEqual([
			{ id: "plain", status: "dead", error: "operator must inspect", source_sha256: "original" },
		]);
	} finally {
		handle.close();
	}
});

test("native hook admission rolls back enqueue when publishing the sealed upload fails", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		const sha256 = "a".repeat(64);
		db.prepare(`INSERT INTO hook_transcript_uploads(id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,storage_state)
			VALUES ('sealed','capture-agent','principal','local','local','codex','session',?,4,'sealed')`).run(sha256);
		const enqueue = () =>
			domainCall(handle, "capture.enqueueHook", {
				...header,
				requestId: "hook",
				input: {
					prepared: {
						input: {
							agentId: "capture-agent",
							harness: "codex",
							sessionId: "session",
							sessionKey: "session",
							project: "/repo",
							basePath: "/scratch",
							workspaceRoots: ["/scratch"],
							transcript: "",
							capturedAt: now,
							endedAt: now,
							upload: {
								kind: "hook",
								agentId: "capture-agent",
								fileId: "sealed",
								principalId: "principal",
								credentialKind: "local",
								credentialId: "local",
								harness: "codex",
								sessionKey: "session",
							},
						},
						source: { path: "signet-upload:sealed", sizeBytes: 4, mtimeMs: 1 },
						sourceIdentity: "upload-test",
						sourceSha256: sha256,
						id: "hook-job",
						createdAt: now,
						maxAttempts: 5,
						comparison: null,
					},
				},
			});
		db.exec(
			"CREATE TRIGGER reject_hook_publish BEFORE UPDATE OF storage_state ON hook_transcript_uploads BEGIN SELECT RAISE(ABORT,'publish refused'); END",
		);
		expect(enqueue).toThrow();
		expect(db.prepare("SELECT id FROM transcript_capture_jobs").all()).toEqual([]);
		db.exec("DROP TRIGGER reject_hook_publish");
		expect(enqueue()).toBe("hook-job");
		expect(db.prepare("SELECT id FROM hook_transcript_receipts").get()).toEqual({ id: "sealed" });
	} finally {
		handle.close();
	}
});

test("capture leases preserve session order and durable obstruction backoff", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		const insert = db.prepare(`INSERT INTO transcript_capture_jobs(
			id, agent_id, harness, project, session_id, session_key, transcript, source_identity, status,
			captured_at, created_at, updated_at
		) VALUES (?, 'capture-agent', 'codex', '/repo', ?, ?, 'evidence', ?, 'pending', ?, ?, ?)`);
		for (const [id, session, source] of [
			["a", "session", "live-turns:a"],
			["b", "session", "live-turns:b"],
			["c", "other", "snapshot:c"],
		])
			insert.run(id, session, session, source, now, now, now);
		const claim = (token: string, at = now, target: DomainWriteHeader["target"] = { kind: "workspace" }) =>
			domainCall(handle, "capture.lease", {
				...header,
				requestId: `claim-${token}`,
				now: at,
				actor: { kind: "scheduler" },
				target,
				input: { lease: { token, expiresAt: "2026-12-27T00:05:00.000Z" } },
			});
		const first = claim("first", now, header.target);
		if (!first) throw new Error("expected a capture lease");
		expect(first.capture).toMatchObject({ id: "a", attempts: 1 });
		expect(claim("first", now, header.target)).toEqual(first);
		const actor = {
			kind: "continuation",
			continuation: {
				kind: "capture",
				lease: first.lease,
				source: first.source,
				lifecycleToken: first.lifecycleToken,
			},
		} as const;
		const release = {
			...header,
			requestId: "lock",
			actor,
			input: { reason: "lock obstructed", retryAt: "2026-12-27T00:00:05.000Z" },
		};
		expect(() =>
			domainCall(handle, "capture.release", {
				...release,
				target: { kind: "agent", scope: { ...first.scope, project: "/wrong" } },
			}),
		).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		expect(domainCall(handle, "capture.release", release)).toBe(1);
		expect(domainCall(handle, "capture.release", release)).toBe(1);
		expect(
			db.prepare("SELECT status, attempts, next_attempt_at FROM transcript_capture_jobs WHERE id='a'").get(),
		).toEqual({ status: "pending", attempts: 0, next_attempt_at: "2026-12-27T00:00:05.000Z" });
		expect(claim("still-early", now, header.target)).toBeNull();
		expect(claim("other")?.capture.id).toBe("c");
		const due = "2026-12-27T00:00:05.000Z";
		expect(domainCall(handle, "capture.release", { ...release, now: due })).toBe(1);
		const next = claim("next", due, header.target);
		expect(next?.capture.id).toBe("a");
		expect(next?.lease.generation).toBe(first.lease.generation + 1);
	} finally {
		handle.close();
	}
});

test.each(["capture.finish", "capture.fail", "capture.drop", "capture.defer"] as const)(
	"settles only the current capture generation with %s",
	(op) => {
		const handle = open(":memory:", { now, networkFilesystem: false });
		try {
			const db = handle.connection();
			db.prepare(`INSERT INTO transcript_capture_jobs(
				id, agent_id, harness, project, session_id, session_key, transcript, source_identity, status,
				attempts, max_attempts, captured_at, created_at, updated_at, lifecycle_token, lease_token, lease_generation, lease_expires_at
			) VALUES ('settle','capture-agent','codex','/repo','session','session','evidence','source','processing',1,3,?,?,?,'life','token',1,?)`).run(
				now,
				now,
				now,
				"2026-12-27T00:05:00.000Z",
			);
			const request = {
				...header,
				actor: {
					kind: "continuation",
					continuation: {
						kind: "capture",
						lease: { jobId: "settle", leaseToken: "token", generation: 1, targetId: "source" },
						lifecycleToken: "life",
						source: { sourceSha256: null, sourceSizeBytes: null, sourceMtimeMs: null },
					},
				},
			} as const;
			if (op === "capture.finish") {
				db.prepare(`INSERT INTO transcript_capture_jobs(id,agent_id,harness,project,session_id,session_key,transcript,source_identity,status,captured_at,created_at,updated_at)
					VALUES ('other-index','capture-agent','codex','/other','session','session','','live-index:session','pending',?,?,?)`).run(
					"2026-12-26T00:00:00.000Z",
					"2026-12-26T00:00:00.000Z",
					"2026-12-26T00:00:00.000Z",
				);
			}
			const run = (base: DomainWriteHeader) => {
				switch (op) {
					case "capture.finish":
						return domainCall(handle, op, {
							...base,
							input: {
								outcome: {
									auditPath: "/audit",
									sourceFormat: "jsonl",
									sourceSha256: "hash",
									sourceSizeBytes: 4,
									sourceMtimeMs: 1,
									supersedesLiveIndex: true,
								},
							},
						});
					case "capture.fail":
						return domainCall(handle, op, { ...base, input: { error: "bad source", terminal: false } });
					case "capture.drop":
						return domainCall(handle, op, { ...base, input: {} });
					case "capture.defer":
						return domainCall(handle, op, { ...base, input: { retryAt: "2026-12-27T00:00:05.000Z" } });
				}
			};
			expect(() => run({ ...request, now: "2026-12-27T00:05:00.000Z" })).toThrow(
				expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
			);
			expect(run(request)).toBe(1);
			expect(run(request)).toBe(1);
			const stored = db
				.prepare("SELECT status, transcript, next_attempt_at, attempts FROM transcript_capture_jobs WHERE id='settle'")
				.get();
			switch (op) {
				case "capture.finish":
					expect(stored).toEqual({ status: "completed", transcript: "", next_attempt_at: null, attempts: 1 });
					expect(db.prepare("SELECT status FROM transcript_capture_jobs WHERE id='other-index'").get()).toEqual({
						status: "pending",
					});
					break;
				case "capture.fail":
					expect(stored).toEqual({
						status: "failed",
						transcript: "evidence",
						next_attempt_at: "2026-12-27T00:00:02.000Z",
						attempts: 1,
					});
					break;
				case "capture.drop":
					expect(stored).toBeNull();
					break;
				case "capture.defer":
					expect(stored).toEqual({
						status: "pending",
						transcript: "evidence",
						next_attempt_at: "2026-12-27T00:00:05.000Z",
						attempts: 0,
					});
					break;
			}
		} finally {
			handle.close();
		}
	},
);

test("capture recovery pages do not reopen unproved dead jobs or touch other scopes", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		const insert = db.prepare(`INSERT INTO transcript_capture_jobs (
			id, agent_id, harness, project, session_id, session_key, transcript, source_identity,
			status, attempts, max_attempts, error, failure_phase, captured_at, created_at, updated_at
		) VALUES (?, ?, 'codex', '/repo', 'session', 'session', 'evidence', ?, ?, ?, 3, 'same error', ?, ?, ?, ?)`);
		insert.run("first", "capture-agent", "first", "processing", 2, null, now, now, now);
		insert.run("later", "capture-agent", "later", "processing", 1, null, now, now, now);
		insert.run("unproved", "capture-agent", "unproved", "dead", 3, null, now, now, now);
		insert.run("wrong", "another-agent", "wrong", "processing", 1, null, now, now, now);
		const run = (requestId: string, cursor: string | null) =>
			domainCall(handle, "capture.recover", {
				...header,
				actor: { kind: "scheduler" },
				requestId,
				input: { page: { limit: 1, cursor } },
			});
		const first = run("recover-1", null);
		expect(first).toEqual({ changed: 1, cursor: "first", complete: false });
		expect(run("recover-1", null)).toEqual(first);
		expect(run("recover-2", first.cursor)).toEqual({ changed: 1, cursor: null, complete: true });
		expect(db.prepare("SELECT id, status, attempts FROM transcript_capture_jobs ORDER BY id").all()).toEqual([
			{ id: "first", status: "failed", attempts: 2 },
			{ id: "later", status: "failed", attempts: 1 },
			{ id: "unproved", status: "dead", attempts: 3 },
			{ id: "wrong", status: "processing", attempts: 1 },
		]);
	} finally {
		handle.close();
	}
});

test("capture scrub removes only completed payloads at the scoped cutoff", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		const insert = db.prepare(`INSERT INTO transcript_capture_jobs (
			id, agent_id, harness, project, session_id, session_key, transcript, raw_transcript, source_identity,
			status, captured_at, created_at, updated_at, completed_at, audit_path
		) VALUES (?, ?, 'codex', '/repo', 'session', 'session', 'evidence', 'raw', ?, ?, ?, ?, ?, ?, '/audit')`);
		const later = "2026-12-27T01:00:00.000Z";
		insert.run("old", "capture-agent", "old", "completed", now, now, now, now);
		insert.run("recent", "capture-agent", "recent", "completed", now, now, now, later);
		insert.run("pending", "capture-agent", "pending", "pending", now, now, now, null);
		insert.run("wrong", "another-agent", "wrong", "completed", now, now, now, now);
		const input = { page: { limit: 1, cursor: null }, cutoff: now };
		const run = (requestId: string) =>
			domainCall(handle, "capture.scrub", {
				...header,
				actor: { kind: "scheduler" },
				requestId,
				input,
			});
		expect(run("scrub")).toEqual({ changed: 1, cursor: null, complete: true });
		expect(run("scrub")).toEqual({ changed: 1, cursor: null, complete: true });
		expect(run("scrub-repeat")).toEqual({ changed: 0, cursor: null, complete: true });
		expect(
			db.prepare("SELECT id, transcript, raw_transcript, audit_path FROM transcript_capture_jobs ORDER BY id").all(),
		).toEqual([
			{ id: "old", transcript: "", raw_transcript: null, audit_path: "/audit" },
			{ id: "pending", transcript: "evidence", raw_transcript: "raw", audit_path: "/audit" },
			{ id: "recent", transcript: "evidence", raw_transcript: "raw", audit_path: "/audit" },
			{ id: "wrong", transcript: "evidence", raw_transcript: "raw", audit_path: "/audit" },
		]);
	} finally {
		handle.close();
	}
});

test("retryDead requires the exact reason and scope before requeuing a dead capture", () => {
	const handle = open(":memory:", { now, networkFilesystem: false });
	try {
		const db = handle.connection();
		db.prepare(`INSERT INTO transcript_capture_jobs (
			id, agent_id, harness, project, session_id, session_key, transcript, source_identity,
			status, attempts, max_attempts, error, captured_at, created_at, updated_at
		) VALUES ('job', 'capture-agent', 'codex', '/repo', 'session', 'session', 'evidence', 'source',
			'dead', 3, 3, 'refused', ?, ?, ?)`).run(now, now, now);
		const call = (expectedReason: string, overrides: Partial<DomainWriteHeader> = {}) =>
			domainCall(handle, "capture.retryDead", {
				...header,
				...overrides,
				input: { jobId: "job", expectedReason },
			});
		expect(() => call("refused ")).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		const row = db.prepare(
			"SELECT status, attempts, error, next_attempt_at FROM transcript_capture_jobs WHERE id = 'job'",
		);
		expect(row.get()).toEqual({ status: "dead", attempts: 3, error: "refused", next_attempt_at: null });
		db.prepare("INSERT INTO session_transcript_deletions(agent_id, session_key, watermark) VALUES (?, ?, ?)").run(
			"capture-agent",
			"session",
			now,
		);
		expect(() => call("refused")).toThrow(expect.objectContaining({ code: "AUTHORITY_CHANGED" }));
		expect(row.get()).toEqual({ status: "dead", attempts: 3, error: "refused", next_attempt_at: null });
		db.prepare("UPDATE session_transcript_deletions SET blocked=0 WHERE agent_id=? AND session_key=?").run(
			"capture-agent",
			"session",
		);
		const result = call("refused");
		expect(result).toEqual({ jobId: "job", status: "pending", nextAttemptAt: null, reason: null });
		expect(row.get()).toEqual({ status: "pending", attempts: 0, error: null, next_attempt_at: null });
		expect(call("refused")).toEqual(result);
		expect(() => call("other")).toThrow(expect.objectContaining({ code: "REQUEST_ID_CONFLICT" }));
		expect(() => call("refused", { requestId: "second" })).toThrow(
			expect.objectContaining({ code: "AUTHORITY_CHANGED" }),
		);
		for (const scope of [
			{ ...header.target.scope, agentId: "sibling" },
			{ ...header.target.scope, project: "/other" },
			{ ...header.target.scope, sessionKey: "other" },
		]) {
			expect(() => call("refused", { target: { kind: "agent", scope } })).toThrow(
				expect.objectContaining({ code: "not_found" }),
			);
		}
	} finally {
		handle.close();
	}
});
