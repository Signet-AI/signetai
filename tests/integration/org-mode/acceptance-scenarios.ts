import assert from "node:assert/strict";
import { OrgDaemon } from "./daemon";
import { connector, Fixture } from "./fixture";
import { deriveClaim } from "./graph";
import { record, request, success, until } from "./http";
import { assertUnchanged, normalize } from "./noninterference";

export async function withFixture(
	run: (fixture: Fixture) => Promise<void>,
	model: "personal" | "single" = "personal",
	seedEvidence = true,
) {
	const daemon = await OrgDaemon.create();
	try {
		await run(await Fixture.create(daemon, model, seedEvidence));
	} finally {
		await daemon.dispose();
	}
}
export async function binding(fixture: Fixture): Promise<void> {
	const alice = fixture.user("alice");
	const bob = fixture.user("bob");
	const before = normalize(
		(await request(fixture.daemon.origin, "/api/memories?agent_id=default", alice.session)).body,
	);
	const attempts: { body: { agentId: string }; headers: Record<string, string>; reason: string }[] = [
		{ body: { agentId: bob.agentId }, headers: {}, reason: "agent_binding_conflict" },
		{ body: { agentId: alice.agentId }, headers: { "x-signet-actor": bob.id }, reason: "actor_conflict" },
		{ body: { agentId: alice.agentId }, headers: { "x-signet-actor-type": "another-user" }, reason: "actor_conflict" },
	];
	for (const attempt of attempts) {
		if (fixture.model === "single" && attempt.reason === "agent_binding_conflict") continue;
		const result = await request(
			fixture.daemon.origin,
			"/api/memory/remember",
			alice.connector,
			"POST",
			{ content: "forbidden-impersonation-quokka", project: "atlas", ...attempt.body },
			attempt.headers,
		);
		assert.equal(result.status, 403, "AC1 POST /api/memory/remember must reject credential binding conflicts");
		assert.equal(record(result.body).reason, attempt.reason);
	}
	const deniedAgent = await request(
		fixture.daemon.origin,
		"/api/memory/remember",
		fixture.user("carol").session,
		"POST",
		{ agentId: fixture.engAgent, content: "forbidden-team-agent-quokka" },
	);
	assert.equal(deniedAgent.status, 403, "AC1 member outside eng must not act as eng-agent");
	assert.equal(record(deniedAgent.body).reason, "agent_not_permitted");
	assertUnchanged(
		before,
		normalize((await request(fixture.daemon.origin, "/api/memories?agent_id=default", alice.session)).body),
		"AC1 denied writes leave no evidence",
	);
}
export async function deactivate(fixture: Fixture): Promise<void> {
	const bob = fixture.user("bob");
	const second = await connector(fixture.daemon, bob.session, bob.deviceId, bob.agentId, "claude-code");
	const credentials = [bob.session, bob.browser, bob.connector, second.credential];
	for (const credential of credentials)
		assert.equal(
			(await request(fixture.daemon.origin, "/api/memories", credential)).status,
			200,
			"AC2 positive pre-deactivation access",
		);
	const result = success(
		await request(fixture.daemon.origin, `/api/org/users/${bob.id}/deactivate`, fixture.admin, "POST", {
			mode: "keep",
			dryRun: false,
		}),
		"POST /api/org/users/:id/deactivate",
	);
	if (typeof result.jobId === "string") await fixture.waitJob(result.jobId);
	for (const credential of credentials) {
		const reply = await request(fixture.daemon.origin, "/api/memories", credential);
		assert.equal(reply.status, 401, "AC2 next request after deactivation must fail for every credential");
		assert(["revoked", "user_deactivated"].includes(String(record(reply.body).reason)));
	}
}
export async function propagation(fixture: Fixture): Promise<void> {
	const user = fixture.user("carol");
	const quote = "atlas propagation-quokka retention award is 75000.";
	const source = await fixture.remember(user, quote);
	const derived = await deriveClaim(fixture, user.agentId, source, quote, "propagation-quokka");
	const path = `/api/memory/${derived.memoryId}?agent_id=default`;
	const before = await request(fixture.daemon.origin, path, fixture.user("alice").session);
	assert.equal(before.status, 200, "AC5 positive: derived claim must be visible before classification");
	assert(JSON.stringify(before.body).includes(quote));
	await fixture.classify("memory", source, user.agentId);
	const absent = await request(
		fixture.daemon.origin,
		"/api/memory/nonexistent-acceptance-id?agent_id=default",
		fixture.user("alice").session,
	);
	for (const restart of [false, true]) {
		if (restart) await fixture.daemon.restart();
		const hidden = await request(fixture.daemon.origin, path, fixture.user("alice").session);
		assert.equal(hidden.status, 404, "AC5 classify must hide cited claim before success and survive restart");
		assertUnchanged(absent.body, hidden.body, "AC5 hidden derived get-by-id equals absent");
		const visible = await request(fixture.daemon.origin, path, user.session);
		assert.equal(visible.status, 200, "AC5 HR audience still sees derived content");
		assert(JSON.stringify(visible.body).includes(quote));
	}
}
export async function attribution(fixture: Fixture): Promise<void> {
	const alice = fixture.user("alice");
	const bob = fixture.user("bob");
	const shared = fixture.model === "single" ? "default" : fixture.engAgent;
	for (const user of [alice, bob]) {
		const key = await connector(fixture.daemon, user.session, user.deviceId, shared);
		await fixture.thread(
			{ ...user, agentId: shared, connector: key.credential },
			`org-speaker-${user.name}`,
			"I prefer dark mode and use a split keyboard.",
		);
	}
	const path = "/api/dream/tools/search_evidence";
	let evidence: Record<string, unknown> = {};
	await until(async () => {
		evidence = success(
			await request(fixture.daemon.origin, path, fixture.admin, "POST", {
				agentId: shared,
				input: { agentId: shared, query: "split keyboard", limit: 50 },
			}),
			`POST ${path}`,
		);
		return [alice, bob].every((user) => JSON.stringify(evidence).includes(user.id));
	}, "AC7 durable speaker-bound evidence capture");
	const serialized = JSON.stringify(evidence);
	for (const user of [alice, bob])
		assert(
			serialized.includes(user.id),
			"AC7 Dreaming evidence must carry credential-bound speaker, even without a name in the text",
		);
	await until(async () => {
		const result = await request(fixture.daemon.origin, `/api/knowledge/entities?agent_id=${shared}`, alice.session);
		const people = objects(result.body).filter(
			(row) =>
				(row.agentId ?? row.agent_id) === shared &&
				(row.person_user_id === alice.id ||
					row.personUserId === alice.id ||
					row.person_user_id === bob.id ||
					row.personUserId === bob.id),
		);
		return (
			new Set(people.map((row) => row.person_user_id ?? row.personUserId)).size === 2 &&
			new Set(people.map((row) => row.id)).size === 2
		);
	}, "AC7 distinct structural person entities for two unnamed shared-agent speakers");
}
function objects(value: unknown): Record<string, unknown>[] {
	if (Array.isArray(value)) return value.flatMap(objects);
	if (value !== null && typeof value === "object") {
		const row = record(value);
		return [row, ...Object.values(row).flatMap(objects)];
	}
	return [];
}
