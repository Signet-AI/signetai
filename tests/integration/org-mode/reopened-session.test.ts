import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { storedTranscript } from "../../../platform/daemon/test-support/transcript-evidence";
import { OrgDaemon } from "./daemon";
import { request, success, until } from "./http";

const harness = { harness: "codex", runtimePath: "plugin" };
const deleted = "User: old evidence\nAssistant: old answer";
const fresh = "User: fresh evidence\nAssistant: fresh answer";
let daemon: OrgDaemon;
let db: Database;

beforeAll(async () => {
	daemon = await OrgDaemon.create(async (starting) => {
		const config = join(starting.workspace, "agent.yaml");
		await writeFile(config, (await readFile(config, "utf8")).replace("mode: team", "mode: local"));
	});
	db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
}, 60_000);

afterAll(async () => {
	db?.close();
	await daemon?.dispose();
});

async function post(path: string, body: object) {
	return success(await request(daemon.origin, path, undefined, "POST", body), path);
}

const transcript = (sessionKey: string) => storedTranscript(db, "session_key = ?", sessionKey);

async function reopen(sessionKey: string, before: object, after: object): Promise<void> {
	const session = { ...harness, sessionKey };
	await post("/api/hooks/session-start", { ...session, ...before });
	await post("/api/hooks/user-prompt-submit", { ...session, ...before, userMessage: "old evidence" });
	await post("/api/hooks/stop", { ...session, lastAssistantMessage: "old answer" });
	await until(async () => transcript(sessionKey) === deleted, "captured the first turns");
	await until(
		async () =>
			success(
				await request(daemon.origin, `/api/sessions/${sessionKey}/transcript?reason=test`, undefined, "DELETE"),
				"delete transcript",
			).status === "complete",
		"deleted the transcript",
	);
	await post("/api/hooks/session-end", session);
	await post("/api/hooks/session-start", { ...session, ...after });
}

for (const [move, before, after] of [
	["no project", {}, {}],
	["the same project", { project: "/w/a" }, { project: "/w/a" }],
	["another project", { project: "/w/a" }, { project: "/w/b" }],
	["no longer a project", { project: "/w/a" }, {}],
] as const) {
	const key = (name: string) => `${name}-${move.replaceAll(" ", "-")}`;

	test(`remember keeps the fresh turns of a session reopened with ${move}`, async () => {
		for (const [name, text, stored] of [
			["fresh", fresh, fresh],
			["resent", `${deleted}\n${fresh}`, fresh],
			["replayed", deleted, null],
		] as const) {
			const sourceId = key(name);
			await reopen(sourceId, before, after);
			await post("/api/memory/remember", {
				...after,
				content: `A fact from ${sourceId}`,
				sourceId,
				sourceType: "codex",
				transcript: text,
			});
			expect({ name, text: transcript(sourceId) ?? null }).toEqual({ name, text: stored });
		}
	}, 60_000);

	test(`a compaction keeps its summary in a session reopened with ${move}`, async () => {
		const sessionKey = key("compacted");
		const summary = `The summary of ${sessionKey}`;
		await reopen(sessionKey, before, after);
		expect(
			await post("/api/hooks/compaction-complete", {
				...harness,
				...after,
				sessionKey,
				summary,
				capturedAt: new Date().toISOString(),
			}),
		).toMatchObject({ success: true });
		expect(db.query("SELECT project FROM memories WHERE content = ?").all(summary)).toEqual([
			{ project: "project" in after ? after.project : null },
		]);
	}, 60_000);
}

test("remember leaves a deleted session that was not reopened without a transcript", async () => {
	const session = { ...harness, sessionKey: "still-deleted" };
	await post("/api/hooks/session-start", session);
	await post("/api/hooks/user-prompt-submit", { ...session, userMessage: "old evidence" });
	await until(async () => transcript(session.sessionKey) !== undefined, "captured the first turn");
	success(
		await request(daemon.origin, "/api/sessions/still-deleted/transcript?reason=test", undefined, "DELETE"),
		"delete transcript",
	);
	await post("/api/memory/remember", {
		content: "A fact from the deleted session",
		sourceId: session.sessionKey,
		sourceType: "codex",
		transcript: fresh,
	});
	expect(transcript(session.sessionKey)).toBeUndefined();
}, 60_000);
