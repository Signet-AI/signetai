import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { OrgDaemon } from "./daemon";
import { captureThread, Fixture } from "./fixture";
import { record, request, success, text, until } from "./http";

test("stored hook session scope survives restart and cannot be retagged", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon);
		const alice = fixture.user("alice");
		const issued = success(
			await request(daemon.origin, "/api/auth/connector-keys", alice.session, "POST", {
				harness: "codex",
				deviceId: alice.deviceId,
				agentId: alice.agentId,
				allowedProjects: ["allowed"],
			}),
			"issue project-limited key",
		);
		const scoped = { bearer: text(issued.secret) };
		const open = "stored-open-atlas";
		const ended = "stored-ended-atlas";
		const base = { harness: "codex", agentId: alice.agentId };
		for (const [route, extra] of [
			["session-start", { project: "atlas" }],
			["user-prompt-submit", { project: "atlas", userMessage: "original atlas evidence" }],
			["stop", { cwd: "atlas", lastAssistantMessage: "atlas reply" }],
		] as const)
			success(
				await request(daemon.origin, `/api/hooks/${route}`, alice.connector, "POST", {
					...base,
					sessionKey: open,
					...extra,
				}),
				route,
			);
		await captureThread(daemon, alice, ended, "ended atlas evidence");
		const transcript = async (sessionKey: string) =>
			success(
				await request(daemon.origin, `/api/sessions/${sessionKey}/transcript?agent_id=${alice.agentId}`, alice.session),
				"read original transcript",
			);
		await until(
			async () => text((await transcript(open)).content).includes("atlas reply"),
			"open transcript persisted",
		);
		const before = new Map(await Promise.all([open, ended].map(async (key) => [key, await transcript(key)] as const)));
		const stop = (sessionKey: string) =>
			request(daemon.origin, "/api/hooks/stop", scoped, "POST", {
				...base,
				sessionKey,
				cwd: "allowed",
				lastAssistantMessage: "INJECTED-STOP",
			});
		assert.equal((await stop(open)).status, 403, "live presence control");
		await daemon.restart();
		const deniedOpen = await stop(open);
		assert.equal(deniedOpen.status, 403, "stored project must deny stop after presence is lost on restart");
		const deniedEnded = await stop(ended);
		assert.equal(deniedEnded.status, deniedOpen.status);
		assert.deepEqual(deniedEnded.body, deniedOpen.body, "ended state must not be a cross-project oracle");
		const bytes = Buffer.from("User: INJECTED-UPLOAD\n");
		for (const sessionKey of [open, ended]) {
			for (const [route, extra] of [
				["session-start", { project: "allowed" }],
				["session-start", { project: "allowed", source: "clear" }],
				["user-prompt-submit", { project: "allowed", userMessage: "INJECTED-PROMPT" }],
				["session-end", { cwd: "allowed", transcript: "User: INJECTED-END" }],
				["session-end", { transcript: "User: INJECTED-END" }],
				["pre-compaction", { project: "allowed" }],
				["session-checkpoint-extract", { project: "allowed", transcript: "User: INJECTED-CHECKPOINT" }],
				["compaction-complete", { project: "allowed", summary: "INJECTED-SUMMARY" }],
				["remember", { project: "allowed", content: "INJECTED-REMEMBER" }],
				["notifications", { project: "allowed", hook: "UserPromptSubmit" }],
				["skill-invocation", { cwd: "allowed", skillName: "INJECTED-SKILL" }],
				["recall", { project: "allowed", query: "atlas" }],
				["synthesis", {}],
				[
					"session-end/uploads",
					{ boundary: "turn", totalBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
				],
			] as const) {
				const reply = await request(daemon.origin, `/api/hooks/${route}`, scoped, "POST", {
					...base,
					sessionKey,
					...extra,
				});
				assert.equal(
					reply.status,
					403,
					`${route} must check the stored project for ${sessionKey}: ${JSON.stringify(reply.body)}`,
				);
			}
			const retained = await transcript(sessionKey);
			assert.equal(retained.project, "atlas");
			assert.equal(retained.content, before.get(sessionKey)?.content);
		}
		for (const [route, extra] of [
			["session-start", { project: "allowed", claimOnly: true, runtimePath: "plugin" }],
			["user-prompt-submit", { project: "allowed", userMessage: "INJECTED-RETAG" }],
			["stop", { cwd: "allowed", lastAssistantMessage: "INJECTED-RETAG" }],
			["session-end", { cwd: "allowed", transcript: "User: INJECTED-RETAG" }],
		] as const) {
			const reply = await request(daemon.origin, `/api/hooks/${route}`, alice.connector, "POST", {
				...base,
				sessionKey: open,
				...extra,
			});
			assert.equal(reply.status, 403, `${route} cannot retag even with an unrestricted key`);
		}
		assert.equal(record(await transcript(open)).project, "atlas");
		const allowed = "stored-allowed-control";
		success(
			await request(daemon.origin, "/api/hooks/user-prompt-submit", scoped, "POST", {
				...base,
				sessionKey: allowed,
				project: "allowed",
				userMessage: "allowed evidence",
			}),
			"allowed prompt positive control",
		);
		success(await stop(allowed), "allowed stop positive control");
		await until(async () => (await transcript(allowed)).project === "allowed", "authorized project persists");
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("a project-bound remember never dedupes into a memory outside its read scope", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon);
		const alice = fixture.user("alice");
		const issued = success(
			await request(daemon.origin, "/api/auth/connector-keys", alice.session, "POST", {
				harness: "codex",
				deviceId: alice.deviceId,
				agentId: alice.agentId,
				allowedProjects: ["allowed"],
			}),
			"issue project-limited key",
		);
		const scoped = { bearer: text(issued.secret) };
		const remember = async (credential: typeof scoped | typeof alice.connector, body: object) =>
			record(
				success(
					await request(daemon.origin, "/api/hooks/remember", credential, "POST", {
						harness: "codex",
						agentId: alice.agentId,
						...body,
					}),
					"remember",
				),
			);
		const hidden = await remember(alice.connector, { content: "unrestricted dedupe probe" });
		const probe = await remember(scoped, { content: "unrestricted dedupe probe" });
		const control = await remember(scoped, { content: "untouched dedupe probe" });
		assert.notEqual(probe.id, hidden.id);
		assert.deepEqual({ ...probe, id: "<id>", content: "<content>" }, { ...control, id: "<id>", content: "<content>" });
		const first = await remember(scoped, { content: "allowed dedupe probe", project: "allowed" });
		const again = await remember(scoped, { content: "allowed dedupe probe", project: "allowed" });
		assert.equal(again.id, first.id);
		assert.equal(again.deduped, true);
	} finally {
		await daemon.dispose();
	}
}, 120_000);
