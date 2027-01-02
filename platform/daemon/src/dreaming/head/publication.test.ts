import { expect, test } from "bun:test";
import { domainCall, open } from "@signet/core-binding";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishMemoryHead } from "./owner";

const now = "2026-12-27T00:00:00.000Z";

test.each([
	"dangling target",
	"symlinked parent",
	"symlinked workspace",
	"authored legacy marker",
	"missing completed projection",
	"native backend creates the agent directory",
])("head publication handles %s without losing bytes", (kind) => {
	const root = mkdtempSync(join(tmpdir(), "head-publish-"));
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const workspace = join(root, "workspace");
		const agent = join(workspace, "agents", "writer");
		const target = join(agent, "MEMORY.md");
		const outside = join(root, "outside");
		mkdirSync(outside);
		mkdirSync(agent, { recursive: true });
		db.prepare(`INSERT INTO memories(id,agent_id,memory_kind,type,visibility,content,created_at,updated_at)
				VALUES ('memo','writer','episodic','fact','private','Meeting is Tuesday.',?,?)`).run(now, now);
		db.exec(
			"INSERT INTO dreaming_passes(id,agent_id,mode,status,scope_key) VALUES('pass','writer','incremental-content','running','writer')",
		);
		expect(
			domainCall(handle, "head.commit", {
				requestId: "commit",
				now,
				deadlineMs: 5000,
				actor: { kind: "principal", principal: { kind: "local" } },
				target: { kind: "agent", scope: { agentId: "writer", project: null, compartmentId: null, sessionKey: null } },
				input: {
					input: {
						passId: "pass",
						entries: [
							{
								entryId: "entry",
								text: "Meeting is Tuesday.",
								support: [{ source_ref: "memory:memo", quote: "Tuesday" }],
							},
						],
					},
				},
			}),
		).toMatchObject({ ok: true, revision: 1 });
		if (kind === "symlinked workspace") {
			const alias = join(root, "alias");
			symlinkSync(workspace, alias, process.platform === "win32" ? "junction" : "dir");
			expect(publishMemoryHead(db, handle, alias, "writer")).toMatchObject({ ok: true, publication: "completed" });
			expect(readFileSync(target, "utf8")).toContain("- Meeting is Tuesday.");
			if (process.platform !== "win32") expect(lstatSync(target).mode & 0o777).toBe(0o666 & ~process.umask());
			return;
		}
		const publish = () => publishMemoryHead(db, handle, workspace, "writer");
		if (kind === "native backend creates the agent directory") {
			rmSync(join(workspace, "agents"), { recursive: true });
			expect(publish()).toMatchObject({ ok: true, publication: "completed" });
			expect(readFileSync(target, "utf8")).toContain("- Meeting is Tuesday.");
			if (process.platform !== "win32") {
				for (const directory of [join(workspace, "agents"), agent]) {
					expect(lstatSync(directory).mode & 0o777).toBe(0o755 & ~process.umask());
				}
			}
			return;
		}
		const authored = "<!-- generated 2026-01-01 by my script -->\nHand-maintained notes\n";
		if (kind === "missing completed projection") {
			expect(publish()).toMatchObject({ ok: true, publication: "completed" });
			const original = readFileSync(target, "utf8");
			rmSync(target);
			expect(publish()).toMatchObject({ ok: true, publication: "completed" });
			expect(readFileSync(target, "utf8")).toBe(original);
			return;
		}
		if (kind === "dangling target") symlinkSync(join(outside, "missing"), target);
		if (kind === "symlinked parent") {
			rmSync(agent, { recursive: true });
			symlinkSync(outside, agent, process.platform === "win32" ? "junction" : "dir");
		}
		if (kind === "authored legacy marker") writeFileSync(target, authored);
		expect(publish()).toMatchObject({ ok: false, publication: "pending" });
		expect(db.prepare("SELECT status FROM memory_head_publications WHERE agent_id='writer'").get()).toEqual({
			status: "pending",
		});
		if (kind === "dangling target") expect(lstatSync(target).isSymbolicLink()).toBe(true);
		if (kind === "symlinked parent") expect(existsSync(join(outside, "MEMORY.md"))).toBe(false);
		if (kind === "authored legacy marker") expect(readFileSync(target, "utf8")).toBe(authored);
	} finally {
		handle.close();
		rmSync(root, { recursive: true, force: true });
	}
});
