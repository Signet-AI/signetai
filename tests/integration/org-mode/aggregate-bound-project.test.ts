import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { OrgDaemon } from "./daemon";
import { Fixture } from "./fixture";
import { type Credential, record, request, success, text } from "./http";

function aggregateProvider() {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(incoming) {
			if (incoming.method === "HEAD") return new Response(null);
			if (new URL(incoming.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "fixture" }] });
			const prompt = JSON.stringify(await incoming.json());
			const content = prompt.includes("Propose focused follow-up")
				? JSON.stringify({ queries: [] })
				: "The Atlas launch window for the allowed project opens on Tuesday at noon.";
			const chunk = (delta: object, finish: string | null) =>
				`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
			return new Response(`${chunk({ role: "assistant", content }, null)}${chunk({}, "stop")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
}

async function withAggregateDaemon(port: number): Promise<OrgDaemon> {
	return await OrgDaemon.create(async (daemon) => {
		const config = join(daemon.workspace, "agent.yaml");
		await writeFile(
			config,
			`${await readFile(config, "utf8")}\ninference:\n  defaultPolicy: fixture\n  targets:\n    fixture:\n      executor: openai-compatible\n      endpoint: http://127.0.0.1:${port}/v1\n      models:\n        default:\n          model: fixture\n          contextWindow: 131072\n  policies:\n    fixture:\n      mode: strict\n      defaultTargets: [fixture/default]\n  workloads:\n    aggregateRecall:\n      target: fixture/default\n`,
		);
	});
}

test("aggregate recall saves into the principal's write project and never beyond its evidence", async () => {
	const provider = aggregateProvider();
	const daemon = await withAggregateDaemon(Number(provider.port));
	try {
		const fixture = await Fixture.createIdentity(daemon);
		const alice = fixture.user("alice");
		const key = async (allowedProjects: readonly string[]): Promise<Credential> => ({
			bearer: text(
				success(
					await request(daemon.origin, "/api/auth/connector-keys", alice.session, "POST", {
						harness: "codex",
						deviceId: alice.deviceId,
						agentId: alice.agentId,
						allowedProjects,
					}),
					"issue project-limited key",
				).secret,
			),
		});
		const scoped = await key(["allowed"]);
		const multi = await key(["allowed", "other"]);
		success(
			await request(daemon.origin, "/api/memory/remember", scoped, "POST", {
				agentId: alice.agentId,
				type: "fact",
				content: "Atlas launch window for the allowed project opens on Tuesday at noon.",
			}),
			"remember allowed evidence",
		);
		success(
			await request(daemon.origin, "/api/memory/remember", alice.session, "POST", {
				agentId: alice.agentId,
				type: "fact",
				content: "Atlas launch window unscoped note says the rocket crew rests on Tuesday.",
			}),
			"remember unscoped evidence",
		);
		const owned = async (id: string) =>
			record(
				success(
					await request(daemon.origin, `/api/memory/${id}?agent_id=${alice.agentId}`, alice.session),
					"owner reads the aggregate",
				),
			);
		const routes = [
			{ path: "/api/memory/recall", extra: {} },
			{ path: "/api/hooks/recall", extra: { harness: "codex" } },
		] as const;
		for (const route of routes) {
			const recall = (credential: Credential, query: string, body: object = {}) =>
				request(daemon.origin, route.path, credential, "POST", {
					agentId: alice.agentId,
					query,
					aggregate: true,
					aggregateBudget: "small",
					...route.extra,
					...body,
				});
			const bound = success(await recall(scoped, `Atlas launch window ${route.path} bound`), `${route.path} bound`);
			const aggregate = record(bound.aggregate);
			assert.equal(aggregate.saved, true, `${route.path} bound aggregate is saved: ${JSON.stringify(bound)}`);
			const savedId = text(aggregate.savedMemoryId);
			const row = await owned(savedId);
			assert.equal(row.project, "allowed", `${route.path}: a bound aggregate takes the bound project`);
			const readBack = await request(daemon.origin, `/api/memory/${savedId}?agent_id=${alice.agentId}`, scoped);
			assert.equal(readBack.status, 200, `${route.path}: bound key reads its own aggregate`);

			const conflicting = await recall(scoped, `Atlas launch window ${route.path} conflict`, { project: "other" });
			assert.equal(conflicting.status, 403, `${route.path} conflicting project: ${JSON.stringify(conflicting.body)}`);

			const ambiguous = await recall(multi, `Atlas launch window ${route.path} ambiguous`);
			assert.equal(ambiguous.status, 403, `${route.path} multi-project save: ${JSON.stringify(ambiguous.body)}`);
			assert.deepEqual(ambiguous.body, { error: "project is required for this credential" });
			const readOnly = await recall(multi, `Atlas launch window ${route.path} read only`, { saveAggregate: false });
			assert.equal(readOnly.status, 200, `${route.path} multi-project read-only aggregate`);
			assert.equal(record(record(readOnly.body).aggregate).saved, false);

			const wide = success(
				await recall(alice.session, `Atlas launch window ${route.path} wide`, { project: "allowed" }),
				`${route.path} unrestricted aggregate`,
			);
			const wideAggregate = record(wide.aggregate);
			const sources = Array.isArray(wideAggregate.sourceMemoryIds) ? wideAggregate.sourceMemoryIds.map(text) : [];
			const sourceProjects = await Promise.all(sources.map(async (id) => (await owned(id)).project ?? null));
			if (wideAggregate.saved === true) {
				const savedProject = (await owned(text(wideAggregate.savedMemoryId))).project ?? null;
				assert(
					savedProject === null || sourceProjects.every((project) => project === savedProject),
					`${route.path}: aggregate in ${String(savedProject)} built from ${JSON.stringify(sourceProjects)}`,
				);
			}
		}
	} finally {
		await daemon.dispose();
		provider.stop(true);
	}
}, 240_000);
