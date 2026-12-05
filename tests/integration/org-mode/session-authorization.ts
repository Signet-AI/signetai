import assert from "node:assert/strict";
import { OrgDaemon } from "./daemon";
import { Fixture, type User } from "./fixture";
import { type Credential, type Reply, record, request, success, text } from "./http";

export interface Scene {
	readonly daemon: OrgDaemon;
	readonly alice: User;
	readonly bob: User;
	readonly scoped: Credential;
}

export async function scene(run: (scene: Scene) => Promise<void>): Promise<void> {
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
		await run({ daemon, alice, bob: fixture.user("bob"), scoped: { bearer: text(issued.secret) } });
	} finally {
		await daemon.dispose();
	}
}

export function hook(
	daemon: OrgDaemon,
	credential: Credential,
	agentId: string,
	route: string,
	body: object,
): Promise<Reply> {
	return request(daemon.origin, `/api/hooks/${route}`, credential, "POST", { harness: "codex", agentId, ...body });
}

export async function transcript(daemon: OrgDaemon, user: User, sessionKey: string): Promise<Record<string, unknown>> {
	const reply = await request(
		daemon.origin,
		`/api/sessions/${encodeURIComponent(sessionKey)}/transcript?agent_id=${user.agentId}`,
		user.session,
	);
	return reply.status === 200 ? record(reply.body) : { status: reply.status };
}

export async function liveSession(
	daemon: OrgDaemon,
	credential: Credential,
	agentId: string,
	sessionKey: string,
	project: string | undefined,
	prompt: string,
	reply: string,
): Promise<void> {
	const where = project === undefined ? {} : { project };
	success(await hook(daemon, credential, agentId, "session-start", { sessionKey, ...where }), "session-start");
	success(
		await hook(daemon, credential, agentId, "user-prompt-submit", { sessionKey, ...where, userMessage: prompt }),
		"user-prompt-submit",
	);
	success(
		await hook(daemon, credential, agentId, "stop", {
			sessionKey,
			...(project === undefined ? {} : { cwd: project }),
			lastAssistantMessage: reply,
		}),
		"stop",
	);
}

export async function presence(
	daemon: OrgDaemon,
	credential: Credential,
	agentId: string,
	sessionKey: string,
	project: string,
): Promise<void> {
	success(
		await request(daemon.origin, "/api/cross-agent/presence", credential, "POST", {
			sessionKey,
			harness: "codex",
			agentId,
			project,
		}),
		`presence ${sessionKey}`,
	);
}

export async function streamSnapshot(origin: string, path: string, credential: Credential): Promise<string> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 15_000);
	const response = await fetch(`${origin}${path}`, {
		headers: { authorization: `Bearer ${credential.bearer}`, accept: "text/event-stream" },
		signal: controller.signal,
	});
	assert.equal(response.status, 200, `stream ${path}`);
	const reader = response.body?.getReader();
	assert(reader, "stream body");
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		while (true) {
			const line = buffer.split("\n").find((entry) => entry.includes('"type":"snapshot"'));
			if (line && buffer.slice(buffer.indexOf(line) + line.length).includes("\n")) return line;
			const chunk = await reader.read();
			if (chunk.done) throw new Error("stream ended before snapshot");
			buffer += decoder.decode(chunk.value, { stream: true });
		}
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

export function same(left: Reply, right: Reply, label: string): void {
	assert.equal(left.status, right.status, `${label} status`);
	assert.equal(JSON.stringify(left.body), JSON.stringify(right.body), `${label} body`);
}
