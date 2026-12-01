import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { type Credential, type Reply, record, request, success } from "./http";
import { presence, same, scene } from "./session-authorization";

test("a bare target session key resolves only in the sender's own agent", async () => {
	await scene(async ({ daemon, alice, bob }) => {
		const send = (credential: Credential, fromAgentId: string, body: object): Promise<Reply> =>
			request(daemon.origin, "/api/cross-agent/messages", credential, "POST", {
				fromAgentId,
				fromSessionKey: "alice-me",
				content: "hello",
				type: "info",
				...body,
			});
		const masked = (reply: Reply, key: string): Reply => ({
			...reply,
			body: JSON.parse(JSON.stringify(reply.body).replaceAll(key, "KEY")),
		});
		await presence(daemon, alice.connector, alice.agentId, "alice-me", "atlas");
		await presence(daemon, bob.connector, bob.agentId, "bob-live", "bobproj");

		const foreign = await send(alice.connector, alice.agentId, { toSessionKey: "bob-live" });
		const unused = await send(alice.connector, alice.agentId, { toSessionKey: "never-used" });
		same(masked(foreign, "bob-live"), masked(unused, "never-used"), "another agent's live key equals an unused key");
		assert(!JSON.stringify(foreign.body).includes(bob.agentId), "no foreign agent id in the reply");

		await presence(daemon, alice.connector, alice.agentId, "shared-k", "atlas");
		const own = record(success(await send(alice.connector, alice.agentId, { toSessionKey: "shared-k" }), "own key"));
		assert.equal(record(own.message).toSessionAgentId, alice.agentId);
		await presence(daemon, bob.connector, bob.agentId, "shared-k", "bobproj");
		const squatted = record(
			success(await send(alice.connector, alice.agentId, { toSessionKey: "shared-k" }), "own key after squat"),
		);
		assert.equal(record(squatted.message).toSessionAgentId, alice.agentId, "another agent cannot squat a key");

		const explicitForeign = await send(alice.connector, alice.agentId, {
			toAgentId: bob.agentId,
			toSessionKey: "bob-live",
		});
		const explicitUnused = await send(alice.connector, alice.agentId, {
			toAgentId: bob.agentId,
			toSessionKey: "never-used",
		});
		same(
			masked(explicitForeign, "bob-live"),
			masked(explicitUnused, "never-used"),
			"an unauthorized explicit target equals an unused key",
		);
		const durable = record(
			success(await send(alice.connector, alice.agentId, { toAgentId: bob.agentId }), "durable agent delivery"),
		);
		assert.equal(record(durable.message).toAgentId, bob.agentId);
	});
}, 180_000);
