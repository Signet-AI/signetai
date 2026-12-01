import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { type Credential, record, request, success, until } from "./http";
import { hook, liveSession, presence, same, scene, streamSnapshot } from "./session-authorization";

test("project-bound keys cannot read another project's live session through cross-agent routes", async () => {
	await scene(async ({ daemon, alice, scoped }) => {
		const atlas = "x-auth-atlas";
		const mine = "x-auth-mine";
		await liveSession(
			daemon,
			alice.connector,
			alice.agentId,
			atlas,
			"atlas",
			"ATLAS-SECRET-PROMPT",
			"ATLAS-SECRET-REPLY",
		);
		success(
			await hook(daemon, scoped, alice.agentId, "session-start", { sessionKey: mine, project: "allowed" }),
			"mine",
		);
		const register = async () => {
			await presence(daemon, alice.connector, alice.agentId, atlas, "atlas");
			await presence(daemon, scoped, alice.agentId, mine, "allowed");
		};
		await register();
		const context = (credential: Credential, target: string, caller: string) =>
			request(
				daemon.origin,
				`/api/cross-agent/sessions/${target}/context?caller_session_key=${caller}&agent_id=${alice.agentId}`,
				credential,
			);
		const probe = async (label: string) => {
			await until(
				async () => JSON.stringify((await context(alice.connector, atlas, atlas)).body).includes("ATLAS-SECRET-REPLY"),
				`${label}: owner reads atlas tail`,
			);
			const hidden = await context(scoped, atlas, mine);
			const missing = await context(scoped, "x-auth-never-existed", mine);
			assert.equal(hidden.status, 404, `${label}: hidden context ${JSON.stringify(hidden.body)}`);
			same(hidden, missing, `${label}: hidden context matches a missing session`);
			assert(!JSON.stringify(hidden.body).includes("ATLAS-SECRET"), `${label}: no atlas content`);
			success(await context(scoped, mine, mine), `${label}: own context`);
			const list = success(
				await request(
					daemon.origin,
					`/api/cross-agent/presence?agent_id=${alice.agentId}&include_self=true&session_key=${mine}`,
					scoped,
				),
				`${label}: presence list`,
			);
			const sessions = Array.isArray(list.sessions) ? list.sessions.map(record) : [];
			assert.deepEqual(
				sessions.map((entry) => entry.sessionKey),
				[mine],
				`${label}: presence list only shows readable sessions`,
			);
			assert.equal(list.count, sessions.length, `${label}: count matches visible sessions`);
			const ownerList = success(
				await request(
					daemon.origin,
					`/api/cross-agent/presence?agent_id=${alice.agentId}&include_self=true&session_key=${atlas}`,
					alice.connector,
				),
				`${label}: owner presence list`,
			);
			assert(JSON.stringify(ownerList.sessions).includes(atlas), `${label}: owner still sees atlas`);
			const snapshot = await streamSnapshot(
				daemon.origin,
				`/api/cross-agent/stream?agent_id=${alice.agentId}&include_self=true&session_key=${mine}`,
				scoped,
			);
			assert(snapshot.includes(mine), `${label}: stream shows own session`);
			assert(!snapshot.includes(atlas), `${label}: stream hides atlas session`);
			assert(!snapshot.includes("atlas"), `${label}: stream hides atlas project`);
		};
		await probe("live");
		await daemon.restart();
		await register();
		await probe("restart");
	});
}, 240_000);
