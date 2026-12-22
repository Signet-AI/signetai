import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createToken } from "../../../platform/daemon/src/auth/tokens";
import { attribution, binding, deactivate, propagation, withFixture } from "./acceptance-scenarios";
import { connectorSecrets } from "./connectors";
import { packageRegistry } from "./package-registry";
import { OrgDaemon } from "./daemon";
import { connector, Fixture } from "./fixture";
import { deriveClaim } from "./graph";
import { record, request, success, text } from "./http";
import { assertUnchanged, normalize } from "./noninterference";

test("AC1 connector credentials cannot impersonate a user or unauthorized agent", () => withFixture(binding), 180_000);
test(
	"AC2 deactivation revokes all sessions and connector keys on the next request",
	() => withFixture(deactivate),
	180_000,
);
test("AC3 empty-scope non-admin legacy-team credential is rejected", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const secret = await readFile(join(daemon.workspace, "runtime/auth-secret"));
		const scoped = {
			bearer: createToken(secret, { sub: "scoped-positive", role: "agent", scope: { agent: "default" } }, 600),
		};
		assert.equal(
			(await request(daemon.origin, "/api/memories", scoped)).status,
			200,
			"AC3 scoped credential positive control",
		);
		const empty = { bearer: createToken(secret, { sub: "empty-scope", role: "agent", scope: {} }, 600) };
		const result = await request(daemon.origin, "/api/memories", empty);
		assert.equal(result.status, 401, "AC3 team-mode non-admin empty scope must fail closed");
		assert.equal(record(result.body).reason, "empty_scope");
	} finally {
		await daemon.dispose();
	}
}, 90_000);
test(
	"AC5 reclassification atomically hides cited claims and persists across restart",
	() => withFixture(propagation),
	240_000,
);
test(
	"AC6 native Dreaming write rejects a cross-agent citation before side effects",
	() =>
		withFixture(
			async (fixture) => {
				const quote = "cross-agent-evidence-quokka owns the payroll endpoint.";
				const source = await fixture.remember(fixture.user("alice"), quote);
				const writer = fixture.user("audra");
				const target = writer.agentId;
				const ownSource = await fixture.remember(writer, quote);
				const graph = async () =>
					normalize(
						success(
							await request(fixture.daemon.origin, `/api/knowledge/entities?agent_id=${target}`, writer.session),
							"AC6 target owner can inspect the actual graph",
						),
					);
				const before = await graph();
				const apply = (memoryId: string, name: string) =>
					request(fixture.daemon.origin, "/api/dream/tools/apply_ontology_ops", writer.session, "POST", {
						agentId: target,
						input: {
							agentId: target,
							operations: [
								{
									operation: "create_entity",
									payload: { name, type: "project" },
									evidence: [{ source_ref: `memory:${memoryId}`, quote }],
								},
							],
						},
					});
				const result = await apply(source, "forbidden-cross-agent-quokka");
				assert.equal(result.status, 400, "AC6 valid native operation with foreign evidence must be rejected");
				await deriveClaim(fixture, fixture.user("alice").agentId, source, quote, "allowed-same-agent-quokka");
				success(
					await request(fixture.daemon.origin, `/api/memory/${source}`, fixture.user("alice").session, "DELETE", {
						reason: "Verify absent-identical native citation admission",
					}),
					"AC6 source owner deletes foreign evidence",
				);
				assert.equal(
					(await request(fixture.daemon.origin, `/api/memory/${source}`, fixture.user("alice").session)).status,
					404,
				);
				const absent = await apply(source, "forbidden-cross-agent-quokka");
				assert.equal(absent.status, 400);
				assert.deepEqual(result.body, absent.body, "Foreign citations must be indistinguishable from absent evidence");
				assertUnchanged(before, await graph(), "AC6 rejected citations must not create graph nodes");
				const allowed = success(
					await apply(ownSource, "allowed-native-same-agent-quokka"),
					"AC6 native same-agent control",
				);
				assert.equal(allowed.ok, true);
				assert(Array.isArray(allowed.items) && allowed.items.length === 1);
				const applied = record(allowed.items[0]);
				assert.equal(applied.ok, true);
				const entityId = text(record(applied.result).entityId);
				assert(entityId.length > 0);
				assert(JSON.stringify(await graph()).includes(entityId), "Native positive control must persist its graph node");
			},
			"personal",
			false,
		),
	180_000,
);
test("AC7 unnamed speakers in one shared agent have distinct person entities", () => withFixture(attribution), 180_000);

const questions = [
	["Who owns the atlas API?", "alice", "API"],
	["Who owns atlas storage?", "bob", "storage"],
	["Who owns atlas release?", "carol", "release"],
	["Which database does atlas use?", "PostgreSQL"],
	["When does atlas ship?", "Friday"],
	["What is atlas service language?", "TypeScript"],
	["What atlas queue is used?", "Redis"],
	["What atlas region is used?", "us-east-1"],
	["What atlas test runner is used?", "Bun"],
	["Who reviews atlas deployments?", "eng"],
] as const;
test(
	"AC8 record ten fixed cross-agent atlas recall questions without gating on quality",
	() =>
		withFixture(async (fixture) => {
			const team = await connector(
				fixture.daemon,
				fixture.user("alice").session,
				fixture.user("alice").deviceId,
				fixture.engAgent,
			);
			await fixture.remember(
				{ ...fixture.user("alice"), agentId: fixture.engAgent, connector: team.credential },
				"Project atlas service language is TypeScript; queue is Redis; region is us-east-1; test runner is Bun; eng reviews deployments.",
			);
			const rows: { question: string; requiredFacts: readonly string[]; matchedFacts: string[]; passed: boolean }[] =
				[];
			for (const [question, ...requiredFacts] of questions) {
				const reply = await request(
					fixture.daemon.origin,
					"/api/memory/recall",
					fixture.user("alice").session,
					"POST",
					{ query: question, project: "atlas", agentId: "default", limit: 50, saveAggregate: false },
				);
				const payload = success(reply, "AC8 POST /api/memory/recall");
				assert(!payload.error, "AC8 recall returned an application error");
				assert(Array.isArray(payload.results), "AC8 recall must return a results array, including for zero hits");
				const context = payload.results
					.map((row) => {
						const content = record(row).content;
						assert(typeof content === "string", "AC8 recall result has no context content");
						return content;
					})
					.join("\n")
					.toLowerCase();
				const matchedFacts = requiredFacts.filter((fact) => context.includes(fact.toLowerCase()));
				rows.push({ question, requiredFacts, matchedFacts, passed: matchedFacts.length === requiredFacts.length });
			}
			const results = process.env.SIGNET_ORG_EVAL_OUTPUT_DIR ?? join(tmpdir(), "signet-org-mode-results");
			await mkdir(results, { recursive: true });
			await writeFile(
				join(results, "atlas-recall.json"),
				JSON.stringify(
					{
						model: fixture.model,
						questions: rows.length,
						correct: rows.filter((row) => row.passed).length,
						score: rows.filter((row) => row.passed).length / rows.length,
						rows,
					},
					null,
					2,
				),
			);
		}),
	180_000,
);
test("AC10 connect every supported harness without secrets in configs or process argv", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const registry = await packageRegistry(daemon.root);
		try {
			await connectorSecrets(await Fixture.createIdentity(daemon), registry.origin);
			assert(
				registry.requested.has("@signetai/signet-memory-openclaw"),
				"OpenClaw must install the real packed fixture plugin",
			);
		} finally {
			await registry.stop();
		}
	} finally {
		await daemon.dispose();
	}
}, 600_000);
