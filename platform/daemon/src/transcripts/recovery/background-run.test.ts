import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { backgroundRunDirectories } from "../../inference/router/background-run";
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	rmdirSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { workspaceLayoutFilePath } from "@signet/core";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { parseAuthConfig } from "../../auth";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { registerRepairRoutes } from "../../http/routes/repair-routes";
import { enqueueTranscriptCaptureJob, runTranscriptCaptureOnce } from "../capture/worker";
import { canonicalTranscriptPath } from "../store/jsonl";
import { deleteSessionTranscript } from "../store/lifecycle";
import { deriveSessionEndFallbackId } from "./session-end";
import { runTranscriptRecoveryScan } from "./transcript-recovery-worker";

const keptProjects = process.platform === "linux" ? "/var/tmp" : tmpdir();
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
}

async function stored(): Promise<readonly string[]> {
	const rows = await getDbAccessor().withReadDbAsync((db) =>
		db.prepare("SELECT agent_id, session_key FROM session_transcripts ORDER BY agent_id, session_key").all(),
	);
	return rows.map((row) => `${row.agent_id}/${row.session_key}`);
}

async function repair(body: object): Promise<unknown> {
	const app = new Hono();
	registerRepairRoutes(app, { authConfig: parseAuthConfig(undefined, workspace), getDbAccessor });
	const response = await app.request("/api/repair/background-sessions", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ agentId: "agent-a", ...body }),
	});
	expect(response.status).toBe(200);
	return response.json();
}

beforeEach(async () => {
	previousSignetPath = process.env.SIGNET_PATH;
	workspace = realpathSync(mkdtempSync(join(keptProjects, "signet-background-")));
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

	it.each(["symlinked", "removed"])("knows a %s run directory by its given and its real path", async (state) => {
		const linked = join(home, "linked-workspace");
		symlinkSync(workspace, linked);
		process.env.SIGNET_PATH = linked;
		writeFileSync(workspaceLayoutFilePath(workspace), JSON.stringify({ version: 2 }));
		const run = join(workspace, "runtime", "acpx-background");
		const target = join(home, "elsewhere");
		if (state === "symlinked") {
			mkdirSync(target);
			mkdirSync(dirname(run), { recursive: true });
			symlinkSync(target, run);
		}
		claude("own-given", join(linked, "runtime", "acpx-background"), "Summarize");
		claude("own-real", state === "symlinked" ? target : run, "Summarize");
		claude("person", join(home, "project"), "Hello");
		expect(await scan()).toEqual(["person"]);
	});

	it("keeps a session that records no directory where recovery reads, even in a run folder", async () => {
		const own = join(workspace, ".daemon", "acpx-background");
		const folder = join(home, ".claude", "projects", own.replace(/[^a-zA-Z0-9]/g, "-"));
		const row = { type: "user", isSidechain: false, message: { role: "user", content: "Hello" } };
		settled(join(folder, "never.jsonl"), [{ ...row, sessionId: "never" }]);
		settled(
			join(folder, "late.jsonl"),
			Array.from({ length: 120 }, (_, index) => ({
				...row,
				sessionId: "late",
				...(index > 100 ? { cwd: "/home/u/project" } : {}),
			})),
		);
		claude("beyond-the-read", own, "x".repeat(600 * 1024));
		expect(await scan()).toEqual(["beyond-the-read", "late", "never"]);
	});

	it("purges only sessions one agent captured from this workspace's own runs", async () => {
		const own = join(workspace, ".daemon", "acpx-background");
		for (const session of ["first", "second"])
			await capture("agent-a", session, claude(session, own, "private evidence"), own);
		await capture("agent-b", "first", claude("first", own, "other agent"), own);
		const folder = dirname(claude("undirected", own, "mine"));
		await capture("agent-a", "undirected", join(folder, "undirected.jsonl"), null);
		await capture(
			"agent-a",
			"nested/victim",
			settled(join(folder, "nested", "victim.jsonl"), claudeRecords("victim", own, "mine")),
			null,
		);
		for (const [index, cwd] of elsewhere.entries())
			await capture("agent-a", `person-${index}`, claude(`person-${index}`, cwd, "mine"), cwd);
		const before = await stored();

		expect(await repair({})).toMatchObject({ affected: 0, totalMatching: 2, preview: ["first", "second"] });
		expect(await repair({ batchSize: 1 })).toMatchObject({ totalMatching: 2, preview: ["first"] });
		expect(await stored()).toEqual(before);
		expect(await repair({ dryRun: false, batchSize: 1 })).toMatchObject({
			affected: 1,
			outcome: { status: "partial" },
		});
		expect(await repair({ dryRun: false })).toMatchObject({ affected: 1, success: true });
		expect(await stored()).toEqual(before.filter((row) => row !== "agent-a/first" && row !== "agent-a/second"));
	});

	it("counts bytes a purge kept once when a captured session names the same file twice", async () => {
		const project = join(workspace, "project");
		await capture("agent-a", "first", claude("first", project, "private first"), project);
		const torn = '{"content":"torn';
		appendFileSync(canonicalTranscriptPath(workspace, "claude-code"), `${torn}\n`);

		const input = { agentId: "agent-a", sessionKey: "first", hard: true, changedBy: "test" };
		let deletion = await deleteSessionTranscript(input);
		for (let pass = 0; deletion.status === "pending" && pass < 30; pass++)
			deletion = await deleteSessionTranscript(input);
		expect(deletion).toMatchObject({ status: "complete", retainedUnattributed: 1 });
		if (deletion.status !== "complete") throw new Error("deletion did not complete");
		expect(deletion.retainedUnattributedFiles.filter(({ units }) => units > 0)).toEqual([
			{
				path: relative(workspace, canonicalTranscriptPath(workspace, "claude-code")),
				units: 1,
				bytes: torn.length + 1,
			},
		]);
	});

	it("reports transcript bytes a purge kept because they name no owner", async () => {
		const own = join(workspace, ".daemon", "acpx-background");
		await capture("agent-a", "first", claude("first", own, "private first"), own);
		const torn = '{"content":"torn';
		appendFileSync(canonicalTranscriptPath(workspace, "claude-code"), `${torn}\n`);

		expect(await repair({ dryRun: false })).toMatchObject({
			affected: 1,
			success: true,
			message: expect.stringContaining(`${torn.length + 1} transcript byte(s) without an owner kept`),
			details: { retainedUnattributed: { units: 1, bytes: torn.length + 1, filesTotal: 1 } },
		});
		expect(readFileSync(canonicalTranscriptPath(workspace, "claude-code"), "utf8")).toBe(`${torn}\n`);
	});

	it("counts a purge until it is finished and keeps a session that moved to another project meanwhile", async () => {
		const own = join(workspace, ".daemon", "acpx-background");
		for (const session of ["first", "second"])
			await capture("agent-a", session, claude(session, own, `private ${session}`), own);
		const file = canonicalTranscriptPath(workspace, "claude-code");
		renameSync(file, `${file}.aside`);
		mkdirSync(file);

		const running = repair({ dryRun: false });
		while ((await stored()).includes("agent-a/first")) await Bun.sleep(10);
		await getDbAccessor().withWriteTxAsync((db) =>
			db.prepare("UPDATE session_transcripts SET project = '/home/u/project' WHERE session_key = 'second'").run(),
		);
		const unfinished = { affected: 0, success: false, outcome: { status: "partial" } };
		const first = await running;
		expect(await stored()).toEqual(["agent-a/second"]);
		expect(first).toMatchObject({ ...unfinished, message: expect.stringContaining("1 remaining") });
		expect(await repair({})).toMatchObject({ totalMatching: 1, preview: ["first"] });
		const move = (from: string, to: string, project: string): Promise<unknown> =>
			getDbAccessor().withWriteTxAsync((db) =>
				db
					.prepare("UPDATE session_transcripts SET session_key = ?, project = ? WHERE session_key = ?")
					.run(to, project, from),
			);
		const other = mkdtempSync(join(tmpdir(), "signet-linked-"));
		symlinkSync(other, own);
		expect(await backgroundRunDirectories()).toEqual([own, realpathSync(other)]);
		await move("second", "session:first", realpathSync(other));
		expect(await repair({})).toMatchObject({ totalMatching: 1, preview: ["first"] });
		await move("session:first", "second", "/home/u/project");
		rmSync(own);
		rmSync(other, { recursive: true });
		expect(await repair({ dryRun: false })).toMatchObject(unfinished);

		rmdirSync(file);
		renameSync(`${file}.aside`, file);
		expect(readFileSync(file, "utf8")).toContain("private first");
		expect(await repair({ dryRun: false })).toMatchObject({ affected: 1, success: true });
		expect(readFileSync(file, "utf8")).not.toContain("private first");
		expect(readFileSync(file, "utf8")).toContain("private second");
		expect(await repair({})).toMatchObject({ totalMatching: 0, preview: [] });
		expect(await stored()).toEqual(["agent-a/second"]);
	}, 30_000);
});
