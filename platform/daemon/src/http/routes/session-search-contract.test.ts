import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { localPrincipal } from "../../auth/principal";
import { closeDbAccessor } from "../../db/owner/accessor";
import { upsertSessionTranscriptAsync } from "../../transcripts/store/session-transcripts";
import { registerSessionRoutes } from "./session-routes";

const parent = "agent:main:main";
const current = "agent:main:subagent:abc123";
const sibling = "agent:main:subagent:other";
let dir = "";
let app: Hono;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "signet-session-search-"));
	await initTestDbAccessor(join(dir, "memory.db"), { agentsDir: dir });
	for (const key of [parent, current, sibling]) {
		await upsertSessionTranscriptAsync(key, `User: juniper trunk ports in ${key}`, "openclaw", null, "default");
	}
	app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", localPrincipal());
		await next();
	});
	registerSessionRoutes(app, {
		gitConfig: { enabled: false, autoCommit: false, autoSync: false, syncInterval: 60, remote: "", branch: "" },
		stopGitSyncTimer: async () => {},
		startGitSyncTimer: () => {},
		getGitStatus: async () => ({}),
		gitPull: async () => ({}),
		gitPush: async () => ({}),
		gitSync: async () => ({}),
	});
});

afterEach(async () => {
	await closeDbAccessor();
	rmSync(dir, { recursive: true, force: true });
});

async function found(body: Readonly<Record<string, string>>): Promise<readonly string[]> {
	const response = await app.request("/api/sessions/search", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ query: "juniper", ...body }),
	});
	const result: unknown = await response.json();
	return (
		JSON.stringify(result)
			.match(/"sessionKey":"[^"]+"/g)
			?.map((entry) => entry.slice('"sessionKey":"'.length, -1))
			.sort() ?? []
	);
}

test("currentSessionKey of a sub-agent defaults the search to its parent", async () => {
	expect(await found({ currentSessionKey: current })).toEqual([parent]);
	expect(await found({ currentSessionKey: `session:${current}` })).toEqual([parent]);
	expect(await found({ currentSessionKey: parent })).toEqual([parent, current, sibling].sort());
	expect(await found({ currentSessionKey: current, sessionKey: sibling })).toEqual([sibling]);
	expect(await found({ currentSessionKey: current, sessionKey: current })).toEqual([current]);
	expect(await found({ currentSessionKey: `session:${current}`, sessionKey: current })).toEqual([current]);
});
