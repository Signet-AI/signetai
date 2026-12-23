import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { workspaceLayoutFilePath } from "@signet/core";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { parseAuthConfig } from "../../auth";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { registerRepairRoutes } from "../../http/routes/repair-routes";
import { enqueueTranscriptCaptureJob, runTranscriptCaptureOnce } from "../capture/worker";
import { deriveSessionEndFallbackId } from "./session-end";
import { runTranscriptRecoveryScan } from "./transcript-recovery-worker";

const realOs = { ...os };
mock.module("node:os", () => ({ ...realOs, homedir: () => home }));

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
	await recordRecovered(agentId, path);
}

async function recordRecovered(agentId: string, path: string): Promise<void> {
	await getDbAccessor().withWriteTxAsync((db) => {
		db.prepare(
			"INSERT INTO transcript_recovery_files (agent_id, source_path, harness, size_bytes, mtime_ms, content_sha256, session_id, last_scanned_at) VALUES (?, ?, 'claude-code', 1, 1, 'x', 'x', ?)",
		).run(agentId, path, "2026-12-01T00:00:00.000Z");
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
	workspace = realpathSync(mkdtempSync(join(realOs.tmpdir(), "signet-background-")));
	home = realpathSync(mkdtempSync(join(realOs.tmpdir(), "signet-background-home-")));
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

afterAll(() => {
	mock.module("node:os", () => realOs);
});

describe("background agent sessions", () => {
	const mark = "<signet-background-run/>\n";
	const elsewhere = [
		"C:\\work\\acpx-background",
		"/home/u/work/acpx-background",
		"/srv/other/runtime/acpx-background",
		"/home/u/notes-runtime-acpx-background",
	];

	it("recovers every session outside the directories this workspace runs agents in", async () => {
		const linked = join(home, "linked-workspace");
		symlinkSync(workspace, linked);
		process.env.SIGNET_PATH = linked;
		mkdirSync(join(workspace, ".daemon"));
		writeFileSync(workspaceLayoutFilePath(workspace), JSON.stringify({ version: 2 }));
		mkdirSync(join(workspace, "runtime"), { recursive: true });
		const current = join(workspace, "runtime", "acpx-background");
		claude("own-current", current, "Summarize the evidence");
		claude("own-given", join(linked, "runtime", "acpx-background"), "Summarize the evidence");
		claude("own-legacy", join(workspace, ".daemon", "acpx-background"), "Summarize the evidence");
		claude("own-large", current, "x".repeat(600 * 1024));
		codex("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", current, "Consolidate");

		const people = elsewhere.map((cwd, index) => {
			claude(`person-${index}`, cwd, "Why is this folder here?");
			claude(`person-large-${index}`, cwd, "y".repeat(600 * 1024));
			return [`person-${index}`, `person-large-${index}`];
		});
		claude("person-nested", join(current, "notes"), "Look at this");
		claude("person-quoting", "/home/u/project", `${mark}what is this line?`);
		codex("aaaaaaaa-bbbb-4ccc-8ddd-000000000002", "/home/u/work/acpx-background", "Fix the test");

		expect(await scan()).toEqual(
			[...people.flat(), "person-nested", "person-quoting", "aaaaaaaa-bbbb-4ccc-8ddd-000000000002"].sort(),
		);
	});

	it("purges only sessions one agent captured from this workspace's own runs", async () => {
		const own = join(workspace, ".daemon", "acpx-background");
		await capture("agent-a", "named", claude("named", own, "private evidence"), own);
		await capture("agent-a", "unnamed", claude("unnamed", own, "private evidence"), null);
		await capture("agent-b", "named", claude("named", own, "other agent"), own);
		await capture("agent-b", "bg-shared", claude("bg-shared", own, "other agent"), null);
		await capture("agent-a", "bg-shared", claude("bg-shared", "/home/u/project", "mine"), null);
		await capture("agent-a", "victim", claude("victim", "/home/u/project", "mine"), null);
		await capture("agent-b", "bg-victim", claude("bg-victim", own, "other agent"), null);
		await recordRecovered("agent-a", claude("bg-victim", own, "purged earlier"));
		for (const [index, cwd] of elsewhere.entries()) {
			await capture("agent-a", `person-${index}`, claude(`person-${index}`, cwd, "mine"), cwd);
			await capture("agent-a", `person-unnamed-${index}`, claude(`person-unnamed-${index}`, cwd, "mine"), null);
		}
		const before = await stored();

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
		expect(await repair({ batchSize: 1 })).toMatchObject({ totalMatching: 2, preview: ["named"] });
		expect(await stored()).toEqual(before);
		expect(await repair({ dryRun: false, batchSize: 1 })).toMatchObject({
			affected: 1,
			outcome: { status: "partial" },
		});
		expect(await repair({ dryRun: false })).toMatchObject({ affected: 1, success: true });
		expect(await stored()).toEqual(before.filter((row) => row !== "agent-a/named" && row !== "agent-a/unnamed"));
	});
});
