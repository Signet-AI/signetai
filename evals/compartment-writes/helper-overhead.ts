import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mock } from "bun:test";
import * as core from "../../platform/core/dist/index";
import { domainParentCall } from "../../platform/core/binding";

const samples: Record<string, number[]> = { remember: [], "prompt-submit capture": [] };
let path = "remember";
let measuring = false;
const realHelper = core.compartmentForWrite;
mock.module("../../platform/core/dist/index", () => ({
	...core,
	compartmentForWrite: (...args: Parameters<typeof realHelper>) => {
		const start = performance.now();
		const result = realHelper(...args);
		if (measuring) samples[path]?.push(performance.now() - start);
		return result;
	},
}));
const { commitLiveTurnRowsInTx } = await import("../../platform/daemon/src/transcripts/store/session-transcripts");
const root = await mkdtemp(join(tmpdir(), "signet-bench-benchmark-"));
process.env.SIGNET_PATH = root;
process.env.SIGNET_WORKSPACE = root;
const { initDbAccessor, getDbAccessor, closeDbAccessor } = await import("../../platform/daemon/src/db/owner/accessor");
initDbAccessor(join(root, "signet.db"), { agentsDir: root });
const accessor = getDbAccessor();
await accessor.withWriteTxAsync((db) =>
	db.exec(
		"INSERT INTO users(id,username,display_name,role) VALUES('benchmark-user','bench','Bench','member'); INSERT INTO classifications(id,name) VALUES('cls_bench_bench_agent','Bench agent'),('cls_bench_bench_session','Bench session'),('cls_bench_bench_source','Bench source'); INSERT INTO classification_assignments VALUES('agent','default','default','cls_bench_bench_agent','benchmark-user','now'),('session','benchmark-session','default','cls_bench_bench_session','benchmark-user','now'),('source','benchmark-source','default','cls_bench_bench_source','benchmark-user','now')",
	),
);
await accessor.withWriteTxAsync((db) => {
	const assignment = db.prepare(
		"INSERT INTO classification_assignments VALUES('session',?,'default','cls_bench_bench_session','benchmark-user','now')",
	);
	for (let i = 3; i < 50_000; i++) assignment.run(`other-session-${i}`);
	const job = db.prepare("INSERT INTO org_jobs(id,kind,status,params_json) VALUES(?,'classify',?,?)");
	for (let i = 0; i < 20_000; i++)
		job.run(
			`other-job-${i}`,
			i === 0 ? "running" : "pending",
			JSON.stringify({
				id: "cls_bench_bench_session",
				target: { kind: "session", id: `job-session-${i}`, agentId: "default" },
			}),
		);
});
await accessor.withWriteTxAsync((db) =>
	db.exec("INSERT INTO classification_audience SELECT id,'user','benchmark-user' FROM classifications"),
);
const author = { userId: "benchmark-user", credential: "session:benchmark" };
try {
	await core.withWritePrincipal({ userId: author.userId }, async () => {
		for (const name of Object.keys(samples)) {
			path = name;
			for (let i = 0; i < 250; i++) {
				measuring = i >= 50;
				await accessor.withWriteTxAsync((db) => {
					if (name === "remember") {
						const now = "2026-11-25T12:00:00.000Z";
						const start = performance.now();
						domainParentCall(
							db,
							"memory.insert",
							{
								requestId: `bench-${i}`,
								now,
								deadlineMs: 5000,
								actor: { kind: "principal", principal: { kind: "local" } },
								target: {
									kind: "agent",
									scope: { agentId: "default", project: null, compartmentId: null, sessionKey: "benchmark-session" },
								},
							},
							{
								author,
								id: `bench-${i}`,
								contentHash: `bench-hash-${i}`,
								evidence: [],
								input: {
									content: `Classified benchmark evidence ${i}`,
									who: "bench",
									importance: 0.5,
									memoryType: "fact",
									sourceType: "user",
									sourceId: "benchmark-source",
									createdAt: now,
								},
							},
						);
						if (measuring) samples[name]?.push(performance.now() - start);
					} else {
						db.prepare("UPDATE session_transcripts SET turn_storage=2 WHERE session_key='benchmark-session'").run();
						db.prepare("DELETE FROM session_transcript_turns WHERE session_key='benchmark-session'").run();
						db.prepare("DELETE FROM session_transcripts WHERE session_key='benchmark-session'").run();
						assert.equal(
							commitLiveTurnRowsInTx(db, {
								author,
								agentId: "default",
								sessionKey: "benchmark-session",
								turns: [{ role: "user", content: `Prompt evidence ${i}` }],
								rebuild: null,
								exact: false,
								harness: "codex",
								project: null,
								at: "2026-11-25T12:00:00.000Z",
								capturedAt: "2026-11-25T12:00:00.000Z",
							}),
							"stored",
						);
					}
				});
			}
			measuring = false;
			const timings = samples[name];
			assert(timings && timings.length >= 200, "real writer did not call timed helper");
			timings.sort((a, b) => a - b);
			const p95 = timings[Math.ceil(timings.length * 0.95) - 1];
			assert(p95 !== undefined);
			console.log(
				JSON.stringify({
					benchmark:
						name === "remember" ? "native memory.insert duration" : "actual writer compartmentForWrite duration",
					path: name,
					runtime: `Bun ${Bun.version}`,
					platform: process.platform,
					arch: process.arch,
					sampleCount: timings.length,
					warmupWrites: 50,
					assignmentCount: 50_000,
					jobCount: 20_000,
					p95Ms: p95,
					httpLatencyIncluded: false,
				}),
			);
			assert(p95 < 5, `${name} helper p95 ${p95}ms exceeds 5ms`);
		}
	});
	await accessor.withReadDbAsync((db) => {
		const row = db.prepare("SELECT author_user_id,compartment_id FROM memories WHERE id='bench-249'").get();
		assert.equal(row?.author_user_id, author.userId);
		assert.equal(typeof row?.compartment_id, "number");
		const transcript = db
			.prepare("SELECT speaker_user_id,compartment_id FROM session_transcripts WHERE session_key='benchmark-session'")
			.get();
		assert.equal(transcript?.speaker_user_id, author.userId);
		assert.equal(typeof transcript?.compartment_id, "number");
	});
} finally {
	await closeDbAccessor();
	await rm(root, { recursive: true, force: true });
}
process.exit(0);
