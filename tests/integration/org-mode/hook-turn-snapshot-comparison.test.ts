import assert from "node:assert/strict";
import { test } from "bun:test";
import { OrgDaemon } from "./daemon";
import { Fixture } from "./fixture";
import { record, request, success, text, type Credential } from "./http";
import { assertStagingReleased, committed, snapshot, uploadLarge } from "./hook-snapshot-support";

function readLatencies(daemon: OrgDaemon, credential: Credential, agentId: string, sessionKey: string) {
	const latencies: number[] = [];
	let stop = false;
	const probe = (async () => {
		while (!stop) {
			const started = performance.now();
			const response = await request(
				daemon.origin,
				`/api/sessions/${sessionKey}/transcript?agent_id=${agentId}`,
				credential,
			);
			latencies.push(performance.now() - started);
			assert.equal(response.status, 200);
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	})();
	return async () => {
		stop = true;
		await probe;
		latencies.sort((a, b) => a - b);
		const at = (fraction: number) => Math.round(latencies[Math.floor(latencies.length * fraction)] ?? 0);
		return { reads: latencies.length, p50: at(0.5), p95: at(0.95), max: at(0.9999) };
	};
}

async function deliverPatiently(
	daemon: OrgDaemon,
	credential: Credential,
	agentId: string,
	sessionKey: string,
	uploadId: string,
): Promise<Awaited<ReturnType<typeof request>>> {
	const response = await fetch(`${daemon.origin}/api/hooks/session-end`, {
		method: "POST",
		headers: { authorization: `Bearer ${text(credential.bearer)}`, "content-type": "application/json" },
		body: JSON.stringify({
			agentId,
			harness: "codex",
			sessionKey,
			reason: "turn_snapshot",
			transcriptUpload: { uploadId },
		}),
		signal: AbortSignal.timeout(600_000),
	});
	return { status: response.status, body: await response.json(), headers: response.headers };
}

async function finalizedRewrite(daemon: OrgDaemon, user: { connector: Credential; agentId: string }, session: string) {
	const final = success(
		await snapshot(
			daemon,
			user.connector,
			user.agentId,
			session,
			"final",
			"",
			"User: original q\nAssistant: original a\n",
		),
		"final",
	);
	await committed(daemon, user.connector, user.agentId, final.transcriptCaptureJobId, "final committed");
	return Buffer.from("User: original q\nAssistant: REWRITTEN a\n");
}

function assertRefusedRewrite(result: Awaited<ReturnType<typeof request>>, label: string): void {
	assert.equal(result.status, 409, `${label}: ${JSON.stringify(result.body)}`);
	assert.equal(record(result.body).reason, "transcript_rewrite_on_closed_session");
	assert.equal(record(result.body).retryable, false);
}

test("A21 a 250 MiB worst-case comparison of finalized evidence runs to a verdict", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon),
			user = fixture.user("alice");
		const session = "large-worst-case";
		const head = await finalizedRewrite(daemon, user, session);
		const bytes = Buffer.alloc(250 * 1024 * 1024, "<\n");
		head.copy(bytes);
		const id = await uploadLarge(daemon, user.connector, user.agentId, session, "codex", bytes);
		const stopProbe = readLatencies(daemon, user.session, user.agentId, session);
		const started = performance.now();
		let result: Awaited<ReturnType<typeof request>>;
		try {
			result = await deliverPatiently(daemon, user.connector, user.agentId, session, id);
		} finally {
			console.log("250 MiB worst-case comparison reads", JSON.stringify(await stopProbe()));
		}
		console.log("250 MiB worst-case comparison ms", Math.round(performance.now() - started));
		assertRefusedRewrite(result, "250 MiB worst-case comparison");
		const replay = await deliverPatiently(daemon, user.connector, user.agentId, session, id);
		assert.deepEqual(replay.body, result.body);
		assertStagingReleased(daemon, user.agentId, session);
	} finally {
		await daemon.dispose();
	}
}, 900_000);

test("A21 four concurrent 100 MiB comparisons all run to a verdict", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon);
		const users = ["alice", "bob", "carol", "cora"].map((name) => fixture.user(name));
		const ids: string[] = [];
		for (const [index, user] of users.entries()) {
			const session = `concurrent-${index}`;
			const head = await finalizedRewrite(daemon, user, session);
			const bytes = Buffer.alloc(100 * 1024 * 1024, "<\n");
			head.copy(bytes);
			ids.push(await uploadLarge(daemon, user.connector, user.agentId, session, "codex", bytes));
		}
		const reader = users[0];
		assert(reader);
		const stopProbe = readLatencies(daemon, reader.session, reader.agentId, "concurrent-0");
		const started = performance.now();
		let results: Awaited<ReturnType<typeof request>>[] = [];
		try {
			results = await Promise.all(
				users.map((user, index) =>
					deliverPatiently(daemon, user.connector, user.agentId, `concurrent-${index}`, ids[index] ?? ""),
				),
			);
		} finally {
			console.log("4x100 MiB comparison reads", JSON.stringify(await stopProbe()));
		}
		console.log("4x100 MiB comparison ms", Math.round(performance.now() - started));
		for (const [index, result] of results.entries()) assertRefusedRewrite(result, `100 MiB comparison ${index}`);
		for (const [index, user] of users.entries()) assertStagingReleased(daemon, user.agentId, `concurrent-${index}`);
	} finally {
		await daemon.dispose();
	}
}, 900_000);
