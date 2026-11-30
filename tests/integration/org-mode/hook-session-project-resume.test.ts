import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { success, text, until } from "./http";
import { hook, liveSession, scene, transcript } from "./session-authorization";

test("later hooks resolve their project against the stored session project", async () => {
	await scene(async ({ daemon, alice, scoped }) => {
		const key = "x-auth-resume";
		await liveSession(daemon, alice.connector, alice.agentId, key, "atlas", "RESUME-PROMPT", "RESUME-REPLY");
		const own = "x-auth-resume-allowed";
		await liveSession(daemon, scoped, alice.agentId, own, "allowed", "ALLOWED-PROMPT", "ALLOWED-REPLY");
		const check = async (label: string, marker: string) => {
			for (const [route, extra] of [
				["stop", { cwd: "atlas/sub", lastAssistantMessage: `${marker}-SUB-STOP` }],
				["stop", { cwd: "atlas/./deeper/", lastAssistantMessage: `${marker}-DEEP-STOP` }],
				["user-prompt-submit", { project: "atlas/sub", userMessage: `${marker}-SUB-PROMPT` }],
				["session-start", { project: "atlas/sub" }],
				["skill-invocation", { cwd: "atlas/sub", skillName: "resume" }],
				["pre-compaction", { project: "atlas/sub" }],
			] as const) {
				const reply = await hook(daemon, alice.connector, alice.agentId, route, { sessionKey: key, ...extra });
				assert.equal(reply.status, 200, `${label}: ${route} ${JSON.stringify(extra)} ${JSON.stringify(reply.body)}`);
			}
			for (const [route, extra] of [
				["stop", { cwd: "other", lastAssistantMessage: `${marker}-OTHER` }],
				["stop", { cwd: "/abs/atlas", lastAssistantMessage: `${marker}-ABS` }],
				["stop", { cwd: "atlas/../other", lastAssistantMessage: `${marker}-DOTDOT` }],
				["stop", { cwd: "atlas-other", lastAssistantMessage: `${marker}-PREFIX` }],
				["skill-invocation", { cwd: "other", skillName: "other" }],
				["pre-compaction", { project: "other" }],
				["recall", { project: "other", query: "resume" }],
			] as const) {
				const reply = await hook(daemon, alice.connector, alice.agentId, route, { sessionKey: key, ...extra });
				assert.equal(reply.status, 403, `${label}: ${route} ${JSON.stringify(extra)} ${JSON.stringify(reply.body)}`);
			}
			await until(
				async () => text((await transcript(daemon, alice, key)).content).includes(`${marker}-DEEP-STOP`),
				`${label}: descendant writes persisted`,
			);
			const row = await transcript(daemon, alice, key);
			assert.equal(row.project, "atlas", `${label}: stored project is fixed`);
			for (const refused of ["OTHER", "ABS", "DOTDOT", "PREFIX"])
				assert(!text(row.content).includes(`${marker}-${refused}`), `${label}: ${refused} refused`);
			success(
				await hook(daemon, scoped, alice.agentId, "stop", {
					sessionKey: own,
					cwd: "allowed/sub",
					lastAssistantMessage: `${marker}-ALLOWED-SUB`,
				}),
				`${label}: project-bound descendant`,
			);
			await until(
				async () => text((await transcript(daemon, alice, own)).content).includes(`${marker}-ALLOWED-SUB`),
				`${label}: project-bound descendant persisted`,
			);
			assert.equal((await transcript(daemon, alice, own)).project, "allowed");
		};
		await check("live", "LIVE");
		await daemon.restart();
		await check("restart", "RESTART");
	});
}, 300_000);
