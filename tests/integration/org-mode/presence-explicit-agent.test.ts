import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { record, request, success } from "./http";
import { presence, scene } from "./session-authorization";

test("organization presence removal requires an explicit agent", async () => {
	await scene(async ({ daemon, alice }) => {
		const key = "presence-explicit-agent";
		await presence(daemon, alice.session, alice.agentId, key, "allowed");
		const listed = async () =>
			JSON.stringify(
				success(
					await request(
						daemon.origin,
						`/api/cross-agent/presence?agent_id=${alice.agentId}&include_self=true`,
						alice.session,
					),
					"list presence",
				),
			).includes(key);
		assert(await listed(), "presence registered");
		const implicit = await request(
			daemon.origin,
			`/api/cross-agent/presence/${encodeURIComponent(key)}`,
			alice.session,
			"DELETE",
		);
		assert.equal(implicit.status, 400, `missing agent is refused: ${JSON.stringify(implicit.body)}`);
		assert(await listed(), "refused removal leaves presence intact");
		const explicit = record(
			success(
				await request(
					daemon.origin,
					`/api/cross-agent/presence/${encodeURIComponent(key)}?agent_id=${alice.agentId}`,
					alice.session,
					"DELETE",
				),
				"explicit removal",
			),
		);
		assert.equal(explicit.removed, true);
		assert(!(await listed()), "explicit removal clears presence");
	});
}, 180_000);
