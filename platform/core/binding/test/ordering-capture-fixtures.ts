import { type DomainWriteOperation, domainCall } from "@signet/core-binding";
import { type Context, type Fixtures, page, payload, scheduler, workspace } from "./ordering-domain-fixtures";

export function captureFixtures({ handle, now }: Context): Fixtures {
	const db = handle.connection();
	const expiresAt = "2026-12-09T00:05:00.000Z";
	const destination = (sessionKey: string) =>
		({ kind: "agent", scope: { agentId: "fixture", project: null, compartmentId: null, sessionKey } }) as const;
	const seed = (id: string) =>
		db
			.prepare(
				"INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_id,session_key,transcript,source_identity,status,captured_at,created_at,updated_at) VALUES (?,'fixture','codex',?,?,'evidence',?,'pending',?,?,?)",
			)
			.run(id, id, id, id, now, now, now);
	const settlement = (operation: DomainWriteOperation) => {
		const live = operation.op === "capture.commitLiveTurn";
		const token = live ? `live-turns:${operation.op}` : `ordering-${operation.op}`;
		seed(token);
		const grant = domainCall(handle, "capture.lease", {
			now,
			deadlineMs: 5000,
			requestId: token,
			actor: scheduler,
			target: destination(token),
			input: { lease: { token, expiresAt } },
		});
		if (!grant) throw new Error("ordering capture lease missing");
		return payload(
			operation,
			{
				kind: "continuation",
				continuation: {
					kind: "capture",
					lease: grant.lease,
					source: grant.source,
					lifecycleToken: grant.lifecycleToken,
				},
			},
			{ kind: "agent", scope: grant.scope },
		);
	};
	const snapshot = (sessionKey: string) => ({
		input: {
			agentId: "fixture",
			sessionId: sessionKey,
			sessionKey,
			harness: "codex",
			project: null,
			transcript: "evidence",
			capturedAt: now,
			endedAt: now,
			basePath: "/scratch",
			workspaceRoots: ["/scratch"],
		},
		source: null,
		stored: null,
		sourceIdentity: `snapshot:${sessionKey}`,
		sourceSha256: "evidence-hash",
		id: `capture-${sessionKey}`,
		createdAt: now,
		maxAttempts: 5,
		comparison: null,
	});
	return {
		"capture.recordPreparedLiveTurn": () =>
			payload(
				{
					op: "capture.recordPreparedLiveTurn",
					input: {
						input: {
							author: { userId: null, credential: "local" },
							harness: "codex",
							capturedAt: now,
							mode: "inline",
							turns: [{ role: "assistant", content: "prepared" }],
						},
					},
				},
				undefined,
				destination("ordering-prepared"),
			),
		"capture.dropConflictingTurn": () => {
			const jobId = "ordering-speaker";
			db.prepare(
				"INSERT INTO transcript_capture_jobs(id,agent_id,harness,session_id,session_key,transcript,source_identity,status,captured_at,created_at,updated_at) VALUES (?,'fixture','codex',?,?,'evidence',?,'pending',?,?,?)",
			).run(jobId, jobId, jobId, `live-turns:${jobId}`, now, now, now);
			return payload({ op: "capture.dropConflictingTurn", input: { jobId } }, undefined, destination(jobId));
		},
		"capture.requeueQuarantined": () => {
			const jobId = "ordering-quarantine";
			seed(jobId);
			db.prepare("UPDATE transcript_capture_jobs SET status='quarantined' WHERE id=?").run(jobId);
			return payload(
				{ op: "capture.requeueQuarantined", input: { page, dryRun: false, maxBatch: 1, ids: [jobId] } },
				undefined,
				destination(jobId),
			);
		},
		"capture.enqueue": () =>
			payload(
				{ op: "capture.enqueue", input: { prepared: snapshot("ordering-snapshot") } },
				undefined,
				destination("ordering-snapshot"),
			),
		"capture.enqueueHook": () => {
			const sessionKey = "ordering-upload";
			const hash = "a".repeat(64);
			db.prepare(
				"INSERT INTO hook_transcript_uploads(id,agent_id,principal_id,credential_kind,credential_id,harness,session_key,sha256,upload_size,storage_state) VALUES ('ordering-upload','fixture','principal','local','local','codex',?,?,4,'sealed')",
			).run(sessionKey, hash);
			const prepared = snapshot(sessionKey);
			return payload(
				{
					op: "capture.enqueueHook",
					input: {
						prepared: {
							...prepared,
							source: { path: "signet-upload:ordering-upload", sizeBytes: 4, mtimeMs: 1 },
							sourceSha256: hash,
							input: {
								...prepared.input,
								upload: {
									kind: "hook",
									agentId: "fixture",
									fileId: "ordering-upload",
									principalId: "principal",
									credentialKind: "local",
									credentialId: "local",
									harness: "codex",
									sessionKey,
								},
							},
						},
					},
				},
				undefined,
				destination(sessionKey),
			);
		},
		"capture.recordLivePrompt": () =>
			payload(
				{
					op: "capture.recordLivePrompt",
					input: {
						input: {
							author: { userId: null, credential: "local" },
							basePath: "/scratch",
							harness: "codex",
							userMessage: "ordering prompt",
						},
					},
				},
				undefined,
				destination("ordering-prompt"),
			),
		"capture.settleUpload": () => payload({ op: "capture.settleUpload", input: { page } }, scheduler, workspace),
		"capture.promote": () => payload({ op: "capture.promote", input: { page } }, scheduler, workspace),
		"capture.scheduleLiveIndex": () =>
			payload(
				{
					op: "capture.scheduleLiveIndex",
					input: { activityAt: now, harness: "codex", answered: true },
				},
				undefined,
				destination("ordering-index"),
			),
		"capture.lease": () => {
			seed("ordering-lease");
			return payload(
				{ op: "capture.lease", input: { lease: { token: "ordering-lease", expiresAt } } },
				scheduler,
				destination("ordering-lease"),
			);
		},
		"capture.commitLiveTurn": () => {
			const scope = {
				agentId: "fixture",
				project: null,
				sessionKey: "live-turns:capture.commitLiveTurn",
				harness: "codex",
			};
			return settlement({
				op: "capture.commitLiveTurn",
				input: {
					outcome: {
						index: { ...scope, answered: false },
						projection: { ...scope, author: { userId: null, credential: "local" }, transcript: "evidence" },
						present: false,
						rebuild: null,
					},
				},
			});
		},
		"capture.release": () => settlement({ op: "capture.release", input: {} }),
		"capture.defer": () => settlement({ op: "capture.defer", input: {} }),
		"capture.drop": () => settlement({ op: "capture.drop", input: {} }),
		"capture.fail": () => settlement({ op: "capture.fail", input: { error: "ordering refusal", terminal: true } }),
		"capture.finish": () =>
			settlement({
				op: "capture.finish",
				input: {
					outcome: {
						auditPath: null,
						sourceFormat: null,
						sourceSha256: "hash",
						sourceSizeBytes: null,
						sourceMtimeMs: null,
					},
				},
			}),
		"capture.recover": () => {
			db.prepare(
				"INSERT INTO transcript_capture_jobs(id, agent_id, harness, session_id, transcript, source_identity, status, attempts, captured_at, created_at, updated_at) VALUES ('ordering-capture-recover','fixture','codex','ordering-session','evidence','ordering-process','processing',1,?,?,?)",
			).run(now, now, now);
			return payload({ op: "capture.recover", input: { page } }, scheduler, workspace);
		},
		"capture.retryDead": () => {
			db.prepare(
				"INSERT INTO transcript_capture_jobs(id, agent_id, harness, session_id, transcript, source_identity, status, error, captured_at, created_at, updated_at) VALUES ('ordering-capture-retry','fixture','codex','ordering-session','evidence','ordering-dead','dead','stored reason',?,?,?)",
			).run(now, now, now);
			return payload({
				op: "capture.retryDead",
				input: { jobId: "ordering-capture-retry", expectedReason: "stored reason" },
			});
		},
		"capture.scrub": () => {
			db.prepare(
				"INSERT INTO transcript_capture_jobs(id, agent_id, harness, session_id, transcript, source_identity, status, captured_at, created_at, updated_at, completed_at) VALUES ('ordering-capture-scrub','fixture','codex','ordering-session','evidence','ordering-scrub','completed',?,?,?,?)",
			).run(now, now, now, now);
			return payload({ op: "capture.scrub", input: { page } }, scheduler, workspace);
		},
	};
}
