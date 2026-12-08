import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { success, text, until } from "./http";
import { hook, liveSession, scene, transcript } from "./session-authorization";

test("project-bound keys cannot touch a NULL-project session of their agent", async () => {
	await scene(async ({ daemon, alice, scoped }) => {
		const key = "x-auth-null";
		await liveSession(
			daemon,
			alice.connector,
			alice.agentId,
			key,
			undefined,
			"LEGACY-NULL-PROMPT",
			"LEGACY-NULL-REPLY",
		);
		await until(
			async () => text((await transcript(daemon, alice, key)).content ?? "").includes("LEGACY-NULL-REPLY"),
			"null-project transcript persisted",
		);
		const before = await transcript(daemon, alice, key);
		assert.equal(before.project, null);
		const attempts = [
			["user-prompt-submit", { userMessage: "SCOPED-NULL-PROMPT" }],
			["stop", { lastAssistantMessage: "SCOPED-NULL-STOP" }],
			["session-end", { transcript: "User: SCOPED-NULL-END" }],
			["remember", { content: "SCOPED-NULL-REMEMBER" }],
			["session-checkpoint-extract", { transcript: "User: SCOPED-NULL-CKPT" }],
			["pre-compaction", {}],
			["compaction-complete", { summary: "SCOPED-NULL-SUMMARY" }],
			["skill-invocation", { skillName: "SCOPED-NULL-SKILL" }],
			["notifications", { hook: "UserPromptSubmit" }],
		] as const;
		const deny = async (label: string) => {
			for (const [route, extra] of attempts) {
				const reply = await hook(daemon, scoped, alice.agentId, route, { sessionKey: key, ...extra });
				assert.equal(reply.status, 403, `${label}: ${route} ${JSON.stringify(reply.body)}`);
			}
			const after = await transcript(daemon, alice, key);
			assert.equal(after.project, null, `${label}: never retagged`);
			assert(!text(after.content).includes("SCOPED-NULL"), `${label}: no scoped evidence appended`);
		};
		await deny("live");
		success(
			await hook(daemon, alice.connector, alice.agentId, "stop", {
				sessionKey: key,
				lastAssistantMessage: "OWNER-NULL-OK",
			}),
			"unrestricted owner keeps legacy access",
		);
		await until(
			async () => text((await transcript(daemon, alice, key)).content).includes("OWNER-NULL-OK"),
			"owner append persisted",
		);
		await daemon.restart();
		await deny("restart");
		success(
			await hook(daemon, alice.connector, alice.agentId, "user-prompt-submit", {
				sessionKey: key,
				userMessage: "OWNER-NULL-RESTART",
			}),
			"unrestricted owner after restart",
		);
	});
}, 240_000);
