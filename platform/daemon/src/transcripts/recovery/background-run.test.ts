import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { parseAuthConfig } from "../../auth";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { registerRepairRoutes } from "../../http/routes/repair-routes";
import { enqueueTranscriptCaptureJob, runTranscriptCaptureOnce } from "../capture/worker";
import { deriveSessionEndFallbackId } from "./session-end";
import { runTranscriptRecoveryScan } from "./transcript-recovery-worker";

let workspace = "";
let home = "";
let previousSignetPath: string | undefined;

function settled(path: string, records: readonly object[]): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, records.map((record) => JSON.stringify(record)).join("\n"));
	const at = new Date(Date.now() - 120_000);
	utimesSync(path, at, at);
	return path;
}

function claudeRecords(session: string, cwd: string, prompt: string): readonly object[] {
	const common = { isSidechain: false, userType: "external", entrypoint: "sdk-ts", cwd, sessionId: session };
	return [
		{ type: "queue-operation", operation: "enqueue", sessionId: session, content: prompt },
		{ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] }, ...common },
		{ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "reply" }] }, ...common },
	];
}

function claude(session: string, cwd: string, prompt: string): string {
	const directory = cwd.replace(/[^a-zA-Z0-9]/g, "-");
	return settled(join(home, ".claude", "projects", directory, `${session}.jsonl`), claudeRecords(session, cwd, prompt));
}

function codex(session: string, cwd: string, prompt: string): string {
	return settled(join(home, ".codex", "sessions", "2026", `rollout-2026-12-01T00-00-00-${session}.jsonl`), [
		{ type: "session_meta", payload: { id: session, cwd, originator: "codex-acp" } },
		{ type: "event_msg", payload: { type: "user_message", message: prompt } },
		{ type: "event_msg", payload: { type: "agent_message", message: "reply" } },
	]);
}

async function scan(): Promise<readonly string[]> {
	const result = await runTranscriptRecoveryScan(getDbAccessor(), workspace, "agent-a", {
		roots: { claudeCode: join(home, ".claude", "projects"), codex: join(home, ".codex", "sessions") },
	});
	const rows = await getDbAccessor().withReadDbAsync((db) =>
		db.prepare("SELECT session_key FROM transcript_capture_jobs ORDER BY session_key").all(),
	);
	expect(rows).toHaveLength(result.enqueued);
	return rows.map((row) => String(row.session_key));
}

async function capture(agentId: string, sessionKey: string, path: string, project: string | null): Promise<void> {
	const at = "2026-12-01T00:00:00.000Z";
	await enqueueTranscriptCaptureJob(getDbAccessor(), {
		agentId,
		harness: "claude-code",
		sessionKey,
		sessionId: await deriveSessionEndFallbackId(sessionKey, path, ""),
		project,
		transcript: "",
		transcriptPath: path,
		basePath: workspace,
		workspaceRoots: [workspace],
		capturedAt: at,
		endedAt: at,
	});
	while (await runTranscriptCaptureOnce(getDbAccessor(), workspace));
	await getDbAccessor().withWriteTxAsync((db) => {
		db.prepare(
			"INSERT INTO transcript_recovery_files (agent_id, source_path, harness, size_bytes, mtime_ms, content_sha256, session_id, last_scanned_at) VALUES (?, ?, 'claude-code', 1, 1, 'x', 'x', ?)",
		).run(agentId, path, at);
	});
}

async function stored(): Promise<readonly string[]> {
	const rows = await getDbAccessor().withReadDbAsync((db) =>
		db.prepare("SELECT agent_id, session_key FROM session_transcripts ORDER BY agent_id, session_key").all(),
	);
	return rows.map((row) => `${row.agent_id}/${row.session_key}`);
}

beforeEach(async () => {
	previousSignetPath = process.env.SIGNET_PATH;
	workspace = realpathSync(mkdtempSync(join(tmpdir(), "signet-background-")));
	home = realpathSync(mkdtempSync(join(tmpdir(), "signet-background-home-")));
	process.env.SIGNET_PATH = workspace;
	await initTestDbAccessor(join(workspace, "memory", "memories.db"));
});

afterEach(async () => {
	await closeDbAccessor();
	if (previousSignetPath === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
	else process.env.SIGNET_PATH = previousSignetPath;
	rmSync(workspace, { recursive: true, force: true });
	rmSync(home, { recursive: true, force: true });
});

describe("background agent sessions", () => {
	it("recovers only sessions the daemon did not start", async () => {
		const mark = "<signet-background-run/>\n";
		claude("internal-v1", "/home/u/.agents/.daemon/acpx-background", "Summarize the evidence");
		claude("internal-v2", "/srv/other/runtime/acpx-background", "You write the daily brief");
		claude("internal-custom", "/var/lib/state/acpx-background", "Consolidate");
		claude("internal-large", "/srv/other/runtime/acpx-background", "x".repeat(600 * 1024));
		claude("internal-marked", "/home/u/project", `${mark}Summarize the evidence`);
		codex("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "/srv/other/runtime/acpx-background", "Consolidate");
		codex("aaaaaaaa-bbbb-4ccc-8ddd-000000000002", "/home/u/project", `${mark}Consolidate`);

		claude("user-sdk", "/home/u/project", "Build my report");
		claude("user-large", "/home/u/project", "y".repeat(600 * 1024));
		claude("user-lookalike", "/home/u/notes-acpx-background", "Why is this folder here?");
		claude("user-quoting", "/home/u/project", `What does "${mark}" mean?`);
		codex("aaaaaaaa-bbbb-4ccc-8ddd-000000000003", "/home/u/project", "Fix the test");

		expect(await scan()).toEqual([
			"aaaaaaaa-bbbb-4ccc-8ddd-000000000003",
			"user-large",
			"user-lookalike",
			"user-quoting",
			"user-sdk",
		]);
	});

	it("purges captured background sessions of one agent, and only when asked to apply", async () => {
		const background = "/srv/other/runtime/acpx-background";
		const lookalike = "/home/u/notes-acpx-background";
		await capture("agent-a", "named", claude("named", background, "private evidence"), background);
		await capture("agent-a", "unnamed", claude("unnamed", background, "private evidence"), null);
		await capture("agent-a", "lookalike", claude("lookalike", lookalike, "mine"), lookalike);
		await capture("agent-a", "lookalike-unnamed", claude("lookalike-unnamed", lookalike, "mine"), null);
		await capture("agent-b", "sibling", claude("sibling", background, "other agent"), background);
		const before = await stored();
		expect(before).toHaveLength(5);

		const app = new Hono();
		registerRepairRoutes(app, { authConfig: parseAuthConfig(undefined, workspace), getDbAccessor });
		const repair = async (body: object): Promise<unknown> => {
			const response = await app.request("/api/repair/background-sessions", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ agentId: "agent-a", ...body }),
			});
			expect(response.status).toBe(200);
			return response.json();
		};

		expect(await repair({})).toMatchObject({ affected: 0, totalMatching: 2, preview: ["named", "unnamed"] });
		expect(await stored()).toEqual(before);
		expect(await repair({ dryRun: false, batchSize: 1 })).toMatchObject({
			affected: 1,
			outcome: { status: "partial" },
		});
		expect(await repair({ dryRun: false })).toMatchObject({ affected: 1, success: true });
		expect(await stored()).toEqual(["agent-a/lookalike", "agent-a/lookalike-unnamed", "agent-b/sibling"]);
	});
});
