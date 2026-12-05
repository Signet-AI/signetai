import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { type Credential, type Reply, record, request, success, text, until } from "./http";
import { hook, liveSession, presence, same, scene, transcript } from "./session-authorization";

test("another principal's live session key behaves exactly like an unknown key", async () => {
	await scene(async ({ daemon, alice, bob, scoped }) => {
		const callers = [
			["unrestricted", alice.connector, "atlas"],
			["scoped", scoped, "allowed"],
		] as const;
		const sequence = async (credential: Credential, project: string, sessionKey: string, caller: string) => {
			const replies: Reply[] = [];
			replies.push(
				await request(
					daemon.origin,
					`/api/cross-agent/sessions/${sessionKey}/context?caller_session_key=${caller}&agent_id=${alice.agentId}`,
					credential,
				),
			);
			replies.push(
				await hook(daemon, credential, alice.agentId, "session-start", {
					sessionKey,
					project,
					claimOnly: true,
					runtimePath: "plugin",
				}),
			);
			replies.push(
				await hook(daemon, credential, alice.agentId, "skill-invocation", {
					sessionKey,
					cwd: project,
					skillName: "oracle-probe",
					runtimePath: "plugin",
				}),
			);
			replies.push(
				await hook(daemon, credential, alice.agentId, "stop", {
					sessionKey,
					cwd: project,
					lastAssistantMessage: "ALICE-ORACLE-STOP",
					runtimePath: "plugin",
				}),
			);
			replies.push(
				await request(
					daemon.origin,
					`/api/cross-agent/messages?agent_id=${alice.agentId}&session_key=${sessionKey}`,
					credential,
				),
			);
			return replies;
		};
		const round = async (label: string) => {
			for (const [name, credential, project] of callers) {
				const caller = `x-auth-caller-${label}-${name}`;
				success(
					await hook(daemon, credential, alice.agentId, "session-start", { sessionKey: caller, project }),
					`${label} ${name} caller`,
				);
				await presence(daemon, credential, alice.agentId, caller, project);
				const foreign = `x-auth-bob-${label}-${name}`;
				const unknown = `x-auth-unknown-${label}-${name}`;
				await liveSession(
					daemon,
					bob.connector,
					bob.agentId,
					foreign,
					"bobproj",
					"BOB-SECRET-PROMPT",
					"BOB-SECRET-REPLY",
				);
				await presence(daemon, bob.connector, bob.agentId, foreign, "bobproj");
				const withBob = await sequence(credential, project, foreign, caller);
				const withoutBob = await sequence(credential, project, unknown, caller);
				assert.equal(withBob.length, withoutBob.length);
				for (const [index, reply] of withBob.entries()) {
					const control = withoutBob[index];
					assert(control, `${label} ${name} step ${index} control`);
					const masked = (value: Reply, key: string): Reply => ({
						...value,
						body: JSON.parse(JSON.stringify(value.body).replaceAll(key, "KEY")),
					});
					same(masked(reply, foreign), masked(control, unknown), `${label} ${name} step ${index}`);
				}
				const bobTranscript = await transcript(daemon, bob, foreign);
				assert.equal(bobTranscript.project, "bobproj", `${label} ${name}: bob row untouched`);
				assert(!text(bobTranscript.content).includes("ALICE-ORACLE"), `${label} ${name}: no write into bob's row`);
				const bobPresence = success(
					await request(
						daemon.origin,
						`/api/cross-agent/presence?agent_id=${bob.agentId}&include_self=true&session_key=${foreign}`,
						bob.connector,
					),
					`${label} ${name}: bob presence`,
				);
				assert(
					(Array.isArray(bobPresence.sessions) ? bobPresence.sessions.map(record) : []).some(
						(entry) => entry.sessionKey === foreign && entry.agentId === bob.agentId && entry.project === "bobproj",
					),
					`${label} ${name}: bob presence intact`,
				);
				await until(
					async () => text((await transcript(daemon, alice, foreign)).content ?? "").includes("ALICE-ORACLE-STOP"),
					`${label} ${name}: alice row is separate`,
				);
				const aliceRow = await transcript(daemon, alice, foreign);
				assert.equal(aliceRow.project, project);
				assert(!text(aliceRow.content).includes("BOB-SECRET"), `${label} ${name}: alice row has no bob evidence`);
			}
		};
		await round("live");
		await daemon.restart();
		await round("restart");
	});
}, 300_000);
