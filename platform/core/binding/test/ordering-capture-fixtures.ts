import { type Context, type Fixtures, page, payload, scheduler, workspace } from "./ordering-domain-fixtures";

export function captureFixtures({ handle, now }: Context): Fixtures {
	const db = handle.connection();
	return {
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
