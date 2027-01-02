import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createToken } from "../../../platform/daemon/src/auth/tokens";
import { OrgDaemon } from "./daemon";
import { Fixture } from "./fixture";
import { record, request, success, text, until, type Credential } from "./http";

for (const mode of ["local", "team", "hybrid"] as const) {
	test(`batch modify preserves the ${mode} miss response`, async () => {
		const daemon = await OrgDaemon.create(async (fixture) => {
			const path = join(fixture.workspace, "agent.yaml");
			const config = await readFile(path, "utf8");
			expect(config).toContain("mode: team");
			await writeFile(path, config.replace("mode: team", `mode: ${mode}`));
		});
		try {
			const credential =
				mode === "local"
					? {}
					: {
							bearer: createToken(
								await readFile(join(daemon.workspace, "runtime", "auth-secret")),
								{
									sub: "batch-miss-writer",
									role: "agent",
									scope: { agent: "default" },
								},
								600,
							),
						};
			const response = await request(daemon.origin, "/api/memory/modify", credential, "POST", {
				reason: "batch correction",
				patches: [{ id: "absent", importance: 0.5 }],
			});
			expect(response.status).toBe(200);
			expect(response.body).toEqual({
				total: 1,
				updated: 0,
				results: [{ id: "absent", status: "not_found", ...(mode === "local" ? {} : { error: "Not found" }) }],
			});
		} finally {
			await daemon.dispose();
		}
	}, 120_000);
}

for (const verb of ["patch", "delete", "modify", "recover"] as const) {
	test(`non-audience ${verb} treats HR evidence as absent`, async () => {
		const daemon = await OrgDaemon.create();
		try {
			const fixture = await Fixture.create(daemon, "single", false);
			const memoryId = await fixture.remember(fixture.user("carol"), `HR mutation ${verb}`, true);
			if (verb === "recover")
				success(
					await request(daemon.origin, `/api/memory/${memoryId}`, fixture.user("carol").session, "DELETE", {
						reason: "prepare recovery",
					}),
					"delete HR evidence",
				);
			const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
			try {
				const before = db.query("SELECT * FROM memories WHERE id=?").get(memoryId);
				const response = await request(
					daemon.origin,
					verb === "modify" ? "/api/memory/modify" : `/api/memory/${memoryId}${verb === "recover" ? "/recover" : ""}`,
					fixture.user("alice").session,
					verb === "patch" ? "PATCH" : verb === "delete" ? "DELETE" : "POST",
					verb === "modify"
						? { reason: "unauthorized", patches: [{ id: memoryId, tags: "hijacked" }] }
						: {
								reason: "unauthorized",
								...(verb === "patch" ? { tags: "hijacked", importance: 0.01, pinned: true } : {}),
							},
				);
				if (verb === "modify") {
					expect(record(response.body).updated).toBe(0);
					expect(record(response.body).results).toEqual([{ id: memoryId, status: "not_found", error: "Not found" }]);
				} else {
					expect(response.status, JSON.stringify(response.body)).toBe(404);
					expect(response.body).toEqual({ id: memoryId, status: "not_found", error: "Not found" });
				}
				expect(db.query("SELECT * FROM memories WHERE id=?").get(memoryId)).toEqual(before);
			} finally {
				db.close();
			}
		} finally {
			await daemon.dispose();
		}
	}, 120_000);
}

interface MutationProbe {
	readonly name: string;
	readonly path: string;
	readonly method: string;
	readonly body?: object;
}
async function rawProbe(origin: string, credential: Credential, probe: MutationProbe) {
	const headers = new Headers({ accept: "application/json, text/event-stream", "content-type": "application/json" });
	if (credential.bearer) headers.set("authorization", `Bearer ${credential.bearer}`);
	if (credential.cookie) headers.set("cookie", credential.cookie);
	if (credential.csrf) headers.set("x-signet-csrf", credential.csrf);
	const response = await fetch(`${origin}${probe.path}`, {
		method: probe.method,
		headers,
		body: probe.body ? JSON.stringify(probe.body) : undefined,
		signal: AbortSignal.timeout(30_000),
	});
	return { status: response.status, raw: await response.text() };
}
async function mutationKey(fixture: Fixture, credential: Credential, agentId = "default", admin = false) {
	const key = success(
		await request(fixture.daemon.origin, "/api/auth/api-keys", credential, "POST", {
			name: "mutation parity",
			agentId,
			permissions: ["recall", "remember", "modify", "forget", "recover", ...(admin ? ["admin"] : [])],
			expiresAt: new Date(Date.now() + 3600_000).toISOString(),
		}),
		"create mutation key",
	);
	return { bearer: text(key.secret) };
}

test.each([false, true])(
	"A14 mutations are byte-identical with hidden evidence and with the same id absent (deleted=%s)",
	async (deleted) => {
		const daemon = await OrgDaemon.create();
		try {
			const fixture = await Fixture.create(daemon, "single", false);
			const memoryId = await fixture.remember(fixture.user("carol"), "HR mutation parity evidence", true);
			if (deleted)
				success(
					await request(daemon.origin, `/api/memory/${memoryId}`, fixture.user("carol").session, "DELETE", {
						reason: "prepare deleted parity",
					}),
					"prepare deleted parity",
				);
			const targetId = await fixture.remember(fixture.user("alice"), "Public supersede target");
			const otherAgent = text(
				success(
					await request(daemon.origin, "/api/agents", fixture.admin, "POST", {
						name: "mutation-isolated",
						kind: "personal",
					}),
					"create separate agent",
				).agentId,
			);
			const credentials = [
				{ name: "member", credential: fixture.user("alice").session },
				{ name: "admin with reach", credential: fixture.admin },
				{ name: "admin without reach", credential: await mutationKey(fixture, fixture.admin, otherAgent, true) },
				{ name: "agent key", credential: await mutationKey(fixture, fixture.user("alice").session) },
				{ name: "compliance", credential: fixture.user("cora").session },
			];
			const reason = "mutation parity";
			const probes: MutationProbe[] = [
				...[
					{ tags: "unauthorized" },
					{ pinned: true },
					{ importance: 0.01 },
					{ content: "immutable content probe" },
					{ type: "decision" },
					{ tags: "stale", if_version: 999 },
				].map((patch, index) => ({
					name: `PATCH ${index}`,
					path: `/api/memory/${memoryId}`,
					method: "PATCH",
					body: { ...patch, reason },
				})),
				{ name: "DELETE", path: `/api/memory/${memoryId}`, method: "DELETE", body: { reason } },
				{ name: "DELETE stale", path: `/api/memory/${memoryId}`, method: "DELETE", body: { reason, if_version: 999 } },
				{ name: "recover", path: `/api/memory/${memoryId}/recover`, method: "POST", body: { reason } },
				{
					name: "recover stale",
					path: `/api/memory/${memoryId}/recover`,
					method: "POST",
					body: { reason, if_version: 999 },
				},
				{ name: "tombstone", path: `/api/memories/${memoryId}/tombstone`, method: "POST", body: { reason } },
				{
					name: "supersede hidden source",
					path: `/api/memories/${memoryId}/supersede`,
					method: "POST",
					body: { reason, superseded_by: targetId },
				},
				{
					name: "supersede hidden target",
					path: `/api/memories/${targetId}/supersede`,
					method: "POST",
					body: { reason, superseded_by: memoryId },
				},
				{
					name: "batch modify",
					path: "/api/memory/modify",
					method: "POST",
					body: { reason, patches: [{ id: memoryId, tags: "unauthorized", if_version: 999 }] },
				},
				...(["preview", "execute"] as const).map((mode) => ({
					name: `batch forget ${mode}`,
					path: "/api/memory/forget",
					method: "POST",
					body: { reason, mode, ids: [memoryId] },
				})),
				...(["", "/history", "/lineage"] as const).map((suffix) => ({
					name: `read ${suffix}`,
					path: `/api/memory/${memoryId}${suffix}`,
					method: "GET",
				})),
				{
					name: "remember supersedes",
					path: "/api/memory/remember",
					method: "POST",
					body: { content: "replacement evidence", supersedes: memoryId, reason },
				},
				...(["memory_modify", "memory_forget", "memory_recover"] as const).map((name) => ({
					name,
					path: "/mcp?agentId=default",
					method: "POST",
					body: {
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: {
							name,
							arguments: { id: memoryId, reason, ...(name === "memory_modify" ? { tags: "unauthorized" } : {}) },
						},
					},
				})),
			];
			const observations: {
				credential: Credential;
				probe: MutationProbe;
				result: { status: number; raw: string };
				label: string;
			}[] = [];
			for (const { name, credential } of credentials) {
				for (const probe of probes) {
					const result = await rawProbe(daemon.origin, credential, probe);
					expect(result.status, `${name}: ${probe.name}: ${result.raw}`).toBeLessThan(500);
					if (probe.name.startsWith("memory_"))
						expect(result.raw, `${name}: ${probe.name}`).toMatch(/isError|agent_binding_conflict/);
					else if (probe.name === "batch modify" && result.status === 200) expect(result.raw).toContain("not_found");
					else if (probe.name.startsWith("batch forget") && result.status === 200)
						expect(JSON.parse(result.raw).results).toEqual([{ id: memoryId, status: "not_found" }]);
					else expect(result.status, `${name}: ${probe.name}: ${result.raw}`).toBeGreaterThanOrEqual(400);
					observations.push({ credential, probe, result, label: `${name}: ${probe.name}` });
				}
			}
			await daemon.stop();
			const db = new Database(join(daemon.workspace, "data/signet.db"));
			try {
				expect(db.query("SELECT version,is_deleted,tags FROM memories WHERE id=?").get(memoryId)).toEqual({
					version: deleted ? 2 : 1,
					is_deleted: deleted ? 1 : 0,
					tags: null,
				});
				db.exec("PRAGMA foreign_keys=OFF");
				db.query("DELETE FROM memories WHERE id=?").run(memoryId);
			} finally {
				db.close();
			}
			await daemon.start();
			for (const observation of observations)
				expect(await rawProbe(daemon.origin, observation.credential, observation.probe), observation.label).toEqual(
					observation.result,
				);
		} finally {
			await daemon.dispose();
		}
	},
	120_000,
);

test("explicit forget ids select visible scoped evidence without exposing hidden peers", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.create(daemon, "single", false);
		const scoped = success(
			await request(daemon.origin, "/api/memory/remember", fixture.user("alice").connector, "POST", {
				content: "Scoped forget selection",
				project: "atlas",
				scope: "project:atlas",
			}),
			"remember scoped evidence",
		);
		const memoryId = text(scoped.id);
		const hiddenId = await fixture.remember(fixture.user("carol"), "Hidden scoped forget peer", true);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			expect(record(db.query("SELECT scope FROM memories WHERE id=?").get(memoryId)).scope).toBe("project:atlas");
			for (const mode of ["preview", "execute"]) {
				const result = success(
					await request(daemon.origin, "/api/memory/forget", fixture.user("alice").session, "POST", {
						mode,
						ids: [memoryId, hiddenId, "absent-forget-peer"],
						reason: "scoped cleanup",
					}),
					`forget scoped evidence ${mode}`,
				);
				expect(result.results).toEqual([
					{ id: hiddenId, status: "not_found" },
					{ id: "absent-forget-peer", status: "not_found" },
					...(mode === "execute" ? [{ id: memoryId, status: "deleted", currentVersion: 1, newVersion: 2 }] : []),
				]);
				if (mode === "preview") {
					expect(result.count).toBe(1);
					expect(result.candidates).toEqual([{ id: memoryId, score: 0, pinned: false, version: 1 }]);
				} else expect(result.deleted).toBe(1);
			}
			expect(db.query("SELECT is_deleted FROM memories WHERE id=?").get(memoryId)).toEqual({ is_deleted: 1 });
			expect(db.query("SELECT is_deleted FROM memories WHERE id=?").get(hiddenId)).toEqual({ is_deleted: 0 });
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 120_000);

async function supersededBy(origin: string, viewer: Credential, memoryId: string): Promise<unknown> {
	const lineage = success(await request(origin, `/api/memory/${memoryId}/lineage`, viewer), "memory lineage");
	const rows = Array.isArray(lineage.lineage) ? lineage.lineage.map(record) : [];
	return rows.find((row) => row.id === memoryId)?.supersededBy;
}
async function supersedeRecords(origin: string, viewer: Credential, memoryId: string) {
	const history = success(await request(origin, `/api/memory/${memoryId}/history`, viewer), "memory history");
	return (Array.isArray(history.history) ? history.history.map(record) : [])
		.filter((row) => row.event === "supersede_detached" || row.event === "supersede_restored")
		.map((row) => ({ event: row.event, reason: row.reason, supersedes: record(row.metadata).supersedes }));
}
async function changeClassification(fixture: Fixture, op: "apply" | "remove", memoryId: string, agentId: string) {
	const result = success(
		await request(
			fixture.daemon.origin,
			`/api/classifications/${fixture.hrId}/${op}`,
			fixture.user("cora").session,
			"POST",
			{ target: { kind: "memory", id: memoryId, agentId } },
		),
		`classification ${op}`,
	);
	if (result.jobId) await fixture.waitJob(text(result.jobId));
}

test("recall treats a predecessor of a newly classified superseder as live for every viewer", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.create(daemon, "single", false);
		const alice = fixture.user("alice");
		const carol = fixture.user("carol");
		const query = "supersederquokka";
		const memoryId = await fixture.remember(alice, `${query} original public evidence`);
		const replacementId = await fixture.remember(carol, `${query} replacement evidence`);
		const recall = async (viewer: typeof alice) => {
			const result = success(
				await request(daemon.origin, "/api/memory/recall", viewer.session, "POST", {
					query,
					agentId: "default",
					project: "atlas",
					limit: 50,
					saveAggregate: false,
				}),
				`recall for ${viewer.name}`,
			);
			expect(Array.isArray(result.results)).toBe(true);
			return (Array.isArray(result.results) ? result.results.map(record) : []).map((row) => row.id);
		};
		success(
			await request(daemon.origin, `/api/memories/${memoryId}/supersede`, carol.session, "POST", {
				superseded_by: replacementId,
				reason: "replacement",
			}),
			"supersede public evidence with public evidence",
		);
		for (const viewer of [alice, carol]) {
			const ids = await recall(viewer);
			expect(ids).toContain(replacementId);
			expect(ids).not.toContain(memoryId);
		}
		await changeClassification(fixture, "apply", replacementId, carol.agentId);
		const aliceIds = await recall(alice);
		expect(aliceIds).toContain(memoryId);
		expect(aliceIds).not.toContain(replacementId);
		const carolIds = await recall(carol);
		expect(carolIds).toContain(memoryId);
		expect(carolIds).toContain(replacementId);
	} finally {
		await daemon.dispose();
	}
}, 120_000);

test("classifying a superseder detaches a narrowing link and removing the classification restores it", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.create(daemon, "single", false);
		const alice = fixture.user("alice");
		const carol = fixture.user("carol");
		const predecessor = await fixture.remember(alice, "Public detach predecessor");
		const successor = await fixture.remember(carol, "Public detach successor");
		success(
			await request(daemon.origin, `/api/memories/${predecessor}/supersede`, carol.session, "POST", {
				superseded_by: successor,
				reason: "newer evidence",
			}),
			"supersede public predecessor",
		);
		for (const viewer of [alice, carol])
			expect(await supersededBy(daemon.origin, viewer.session, predecessor)).toBe(successor);
		await changeClassification(fixture, "apply", successor, carol.agentId);
		for (const viewer of [alice, carol])
			expect(await supersededBy(daemon.origin, viewer.session, predecessor)).toBeNull();
		expect(await supersedeRecords(daemon.origin, carol.session, successor)).toEqual([
			{ event: "supersede_detached", reason: "classification", supersedes: predecessor },
		]);
		expect((await request(daemon.origin, `/api/memory/${successor}/history`, alice.session)).status).toBe(404);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			expect(
				db.query("SELECT superseded_by,superseded_reason,is_deleted FROM memories WHERE id=?").get(predecessor),
			).toEqual({
				superseded_by: null,
				superseded_reason: null,
				is_deleted: 0,
			});
			expect(
				db
					.query(
						"SELECT m.compartment_id=h.compartment_id AS same FROM memories m JOIN memory_history h ON h.memory_id=m.id WHERE m.id=? AND h.event='supersede_detached'",
					)
					.get(successor),
			).toEqual({ same: 1 });
		} finally {
			db.close();
		}
		await changeClassification(fixture, "remove", successor, carol.agentId);
		for (const viewer of [alice, carol])
			expect(await supersededBy(daemon.origin, viewer.session, predecessor)).toBe(successor);
		expect(await supersedeRecords(daemon.origin, carol.session, successor)).toEqual([
			{ event: "supersede_detached", reason: "classification", supersedes: predecessor },
			{ event: "supersede_restored", reason: "classification", supersedes: predecessor },
		]);
		const restored = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			expect(restored.query("SELECT superseded_reason FROM memories WHERE id=?").get(predecessor)).toEqual({
				superseded_reason: "newer evidence",
			});
		} finally {
			restored.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);

async function detachRecords(origin: string, viewer: Credential, memoryId: string) {
	const history = success(await request(origin, `/api/memory/${memoryId}/history`, viewer), "memory history");
	return (Array.isArray(history.history) ? history.history.map(record) : [])
		.filter((row) => row.event === "supersede_detached")
		.map((row) => ({ reason: row.reason, metadata: row.metadata }));
}

test("a detach record redacts every field derived from a predecessor its reader cannot read", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.create(daemon, "single", false);
		const alice = fixture.user("alice");
		const carol = fixture.user("carol");
		const secret = "SECRETREASON-layoff-plan";
		const supersede = async (predecessor: string, successor: string, reason: string) =>
			success(
				await request(daemon.origin, `/api/memories/${predecessor}/supersede`, alice.session, "POST", {
					superseded_by: successor,
					reason,
				}),
				"supersede",
			);
		const legalPredecessor = await fixture.remember(alice, "Legal predecessor evidence");
		const legalSuccessor = await fixture.remember(carol, "Legal successor evidence");
		await supersede(legalPredecessor, legalSuccessor, `${secret}-legal`);
		const projectPredecessor = text(
			success(
				await request(daemon.origin, "/api/memory/remember", alice.connector, "POST", {
					content: "Unprojected predecessor evidence",
					agentId: alice.agentId,
					type: "fact",
					visibility: "private",
				}),
				"remember unprojected predecessor",
			).id,
		);
		const projectSuccessor = text(
			success(
				await request(daemon.origin, "/api/memory/remember", carol.connector, "POST", {
					content: "Project successor evidence",
					project: "bounded",
					agentId: carol.agentId,
					type: "fact",
					visibility: "private",
				}),
				"remember project successor",
			).id,
		);
		await daemon.stop();
		const linked = new Database(join(daemon.workspace, "data/signet.db"));
		try {
			linked
				.query(
					"UPDATE memories SET superseded_by=?,superseded_at='2026-01-02T03:04:05.000Z',superseded_reason=? WHERE id=?",
				)
				.run(projectSuccessor, `${secret}-project`, projectPredecessor);
		} finally {
			linked.close();
		}
		await daemon.start();
		for (const successor of [legalSuccessor, projectSuccessor])
			await changeClassification(fixture, "apply", successor, carol.agentId);
		const legal = success(
			await request(daemon.origin, "/api/classifications", fixture.user("cora").session, "POST", {
				name: "Legal",
				audience: [{ kind: "user", id: alice.id }],
			}),
			"create legal classification",
		);
		const applied = success(
			await request(
				daemon.origin,
				`/api/classifications/${text(legal.id)}/apply`,
				fixture.user("cora").session,
				"POST",
				{
					target: { kind: "memory", id: legalPredecessor, agentId: carol.agentId },
				},
			),
			"apply legal classification",
		);
		if (applied.jobId) await fixture.waitJob(text(applied.jobId));
		const issued = success(
			await request(daemon.origin, "/api/auth/connector-keys", carol.session, "POST", {
				harness: "codex",
				deviceId: carol.deviceId,
				agentId: carol.agentId,
				allowedProjects: ["bounded"],
			}),
			"issue project-bound key",
		);
		const bounded = { bearer: text(issued.secret) };
		expect((await request(daemon.origin, `/api/memory/${legalPredecessor}`, carol.session)).status).toBe(404);
		expect((await request(daemon.origin, `/api/memory/${projectPredecessor}`, bounded)).status).toBe(404);
		expect((await request(daemon.origin, `/api/memory/${projectSuccessor}`, bounded)).status).toBe(200);
		const redacted = [{ reason: null, metadata: { supersedes: null, supersededAt: null, supersededReason: null } }];
		const views = [
			[carol.session, legalSuccessor],
			[bounded, projectSuccessor],
		] as const;
		const leaks = [];
		for (const [viewer, successor] of views)
			leaks.push(
				JSON.stringify((await request(daemon.origin, `/api/memory/${successor}/history`, viewer)).body).includes(
					secret,
				),
			);
		expect(leaks).toEqual([false, false]);
		for (const [viewer, successor] of views)
			expect(await detachRecords(daemon.origin, viewer, successor)).toEqual(redacted);
		expect(await detachRecords(daemon.origin, carol.session, projectSuccessor)).toEqual([
			{
				reason: "classification",
				metadata: {
					supersedes: projectPredecessor,
					supersededAt: expect.any(String),
					supersededReason: `${secret}-project`,
				},
			},
		]);
	} finally {
		await daemon.dispose();
	}
}, 240_000);

test("an idempotent retry returns its author's original write after classification and never another author's", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.create(daemon, "single", false);
		const alice = fixture.user("alice");
		const bob = fixture.user("bob");
		const body = {
			content: "Idempotent retry evidence",
			project: "atlas",
			agentId: alice.agentId,
			type: "fact",
			visibility: "private",
			idempotencyKey: "retry-key-1",
		};
		const remember = async (user: typeof alice) =>
			record(success(await request(daemon.origin, "/api/memory/remember", user.connector, "POST", body), "remember"));
		const first = await remember(alice);
		const retried = await remember(alice);
		expect(retried.id).toBe(first.id);
		await changeClassification(fixture, "apply", text(first.id), alice.agentId);
		expect((await request(daemon.origin, `/api/memory/${text(first.id)}`, alice.session)).status).toBe(404);
		success(
			await request(daemon.origin, `/api/memory/${text(first.id)}`, fixture.user("carol").session, "PATCH", {
				tags: "hr-only-tag",
				reason: "hr edit",
			}),
			"HR edit",
		);
		const afterClassification = await remember(alice);
		expect(afterClassification).toEqual({ id: first.id, deduped: true });
		expect(JSON.stringify(afterClassification)).not.toContain("hr-only-tag");
		const other = await remember(bob);
		expect(other.id).not.toBe(first.id);
		expect(other.deduped).toBeUndefined();
		const temporalBody = {
			...body,
			content: "Idempotent temporal retry evidence",
			idempotencyKey: "retry-key-temporal",
			validFrom: "2026-01-01T00:00:00.000Z",
			validUntil: "2027-01-01T00:00:00.000Z",
			observedAt: "2026-01-02T00:00:00.000Z",
		};
		const rememberTemporal = async (extra: object = {}) =>
			await request(daemon.origin, "/api/memory/remember", alice.connector, "POST", { ...temporalBody, ...extra });
		const temporalFirst = record(success(await rememberTemporal(), "temporal remember"));
		const temporalRetried = record(success(await rememberTemporal(), "temporal retry"));
		expect(temporalRetried.id).toBe(temporalFirst.id);
		await changeClassification(fixture, "apply", text(temporalFirst.id), alice.agentId);
		const edgesFor = (id: string) => {
			const edgeDb = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
			try {
				return edgeDb
					.query("SELECT facet,start_at,end_at,provenance_json FROM temporal_edges WHERE subject_id=? ORDER BY facet")
					.all(id);
			} finally {
				edgeDb.close();
			}
		};
		const edgesBefore = edgesFor(text(temporalFirst.id));
		expect(edgesBefore.length).toBeGreaterThan(0);
		for (const extra of [
			{},
			{
				validFrom: "1999-01-01T00:00:00.000Z",
				validUntil: "1999-02-01T00:00:00.000Z",
				sourceCreatedAt: "1999-01-01T00:00:00.000Z",
			},
		]) {
			const replay = await rememberTemporal(extra);
			expect({ status: replay.status, body: replay.body }).toEqual({
				status: 200,
				body: { id: temporalFirst.id, deduped: true },
			});
		}
		expect(edgesFor(text(temporalFirst.id))).toEqual(edgesBefore);
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			expect(
				db
					.query("SELECT author_user_id AS author FROM memories WHERE idempotency_key='retry-key-1' ORDER BY rowid")
					.all(),
			).toEqual([{ author: alice.id }, { author: bob.id }]);
		} finally {
			db.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("an idempotent replay returns the stored row a fresh read returns and flags a conflicting body", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.createIdentity(daemon);
		const alice = fixture.user("alice");
		const remember = (extra: object) =>
			request(daemon.origin, "/api/memory/remember", alice.session, "POST", {
				agentId: alice.agentId,
				type: "fact",
				project: "alpha",
				idempotencyKey: "K1",
				...extra,
			});
		const id = text(record(success(await remember({ content: "original content one" }), "first write")).id);
		const read = async () => record(success(await request(daemon.origin, `/api/memory/${id}`, alice.session), "read"));
		const stored = await read();
		const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			expect(
				db.query("SELECT COUNT(*) AS n FROM embeddings WHERE source_type='memory' AND source_id=?").get(id),
			).toEqual({ n: 0 });
		} finally {
			db.close();
		}
		const replayOf = (fields: Record<string, unknown>) => ({
			id,
			type: fields.type,
			tags: fields.tags ?? "",
			pinned: Boolean(fields.pinned),
			importance: fields.importance,
			content: fields.content,
			embedded: false,
			deduped: true,
		});
		const identical = await remember({ content: "original content one" });
		expect({ status: identical.status, body: identical.body }).toEqual({ status: 200, body: replayOf(stored) });
		const conflicting = await remember({
			content: "COMPLETELY DIFFERENT content two",
			tags: "x",
			importance: 1,
			pinned: true,
		});
		expect({ status: conflicting.status, body: conflicting.body }).toEqual({
			status: 200,
			body: { ...replayOf(stored), replayMismatch: true },
		});
		expect(await read()).toEqual(stored);
		expect(stored).toMatchObject({ content: "original content one", tags: null, importance: 0.8, pinned: 0 });
	} finally {
		await daemon.dispose();
	}
}, 240_000);

interface SupersedeWorld {
	readonly refusals: readonly unknown[];
	readonly probes: Record<string, { status: number; raw: string }>;
	readonly carolRecords: readonly unknown[];
	readonly repairJob: unknown;
}
async function completedRepairJob(origin: string, admin: Credential): Promise<unknown> {
	let job: Record<string, unknown> = {};
	for (const end = Date.now() + 60_000; job.status !== "complete"; await Bun.sleep(100)) {
		const reply = await request(origin, "/api/org/jobs/job_supersede_audience_repair", admin);
		job = record(reply.body);
		if (Date.now() > end) throw new Error(`repair marker incomplete: ${reply.status} ${JSON.stringify(reply.body)}`);
	}
	const listed = record((await request(origin, "/api/org/jobs?kind=supersede-audience-repair", admin)).body).jobs;
	return {
		job: { kind: job.kind, status: job.status, params_json: job.params_json, progress_json: job.progress_json },
		listed: Array.isArray(listed)
			? listed.map((row) => {
					const item = record(row);
					return { kind: item.kind, status: item.status, progress_json: item.progress_json };
				})
			: listed,
	};
}
async function supersedeWorld(withHidden: boolean): Promise<SupersedeWorld> {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.create(daemon, "single", false);
		const alice = fixture.user("alice");
		const carol = fixture.user("carol");
		const routeId = await fixture.remember(alice, "Public route predecessor");
		const rememberId = await fixture.remember(alice, "Public remember predecessor");
		const repairId = await fixture.remember(alice, "Public repair predecessor");
		const targetId = await fixture.remember(alice, "Public replacement");
		const names = new Map([
			[routeId, "<route>"],
			[rememberId, "<remember>"],
			[repairId, "<repair>"],
			[targetId, "<target>"],
		]);
		const refusals: unknown[] = [];
		let carolRecords: unknown[] = [];
		let repairJob: unknown = null;
		const hiddenId = withHidden ? await fixture.remember(carol, "HR replacement", true) : null;
		if (hiddenId) {
			names.set(hiddenId, "<hidden>");
			for (const id of [routeId, rememberId, repairId]) {
				const refused = await rawProbe(daemon.origin, carol.session, {
					name: "narrowing supersede",
					path: `/api/memories/${id}/supersede`,
					method: "POST",
					body: { superseded_by: hiddenId },
				});
				refusals.push({ status: refused.status, body: JSON.parse(refused.raw) });
			}
			await daemon.stop();
			const db = new Database(join(daemon.workspace, "data/signet.db"));
			try {
				const link = db.query(
					"UPDATE memories SET superseded_by=?,superseded_at='2026-01-01T00:00:00.000Z',superseded_reason='pre-upgrade link' WHERE id=?",
				);
				for (const id of [routeId, rememberId, repairId]) link.run(hiddenId, id);
				db.query("DELETE FROM org_jobs WHERE kind='supersede-audience-repair'").run();
			} finally {
				db.close();
			}
			await daemon.start();
		} else {
			await daemon.stop();
			await daemon.start();
		}
		const probes = {
			route: await rawProbe(daemon.origin, alice.session, {
				name: "route supersede",
				path: `/api/memories/${routeId}/supersede`,
				method: "POST",
				body: { superseded_by: targetId },
			}),
			remember: await rawProbe(daemon.origin, alice.session, {
				name: "remember supersedes",
				path: "/api/memory/remember",
				method: "POST",
				body: {
					content: "Same-scope replacement via remember",
					project: "atlas",
					visibility: "private",
					supersedes: rememberId,
				},
			}),
		};
		const created = record(JSON.parse(probes.remember.raw)).id;
		if (typeof created === "string") names.set(created, "<created>");
		if (hiddenId) {
			const hidden = hiddenId;
			await until(
				async () => (await supersededBy(daemon.origin, carol.session, repairId)) === null,
				"at-rest narrowing supersede repair",
				60_000,
			);
			repairJob = await completedRepairJob(daemon.origin, fixture.admin);
			carolRecords = (await supersedeRecords(daemon.origin, carol.session, hidden)).map((row) => ({
				...row,
				supersedes: names.get(String(row.supersedes)),
			}));
			expect((await request(daemon.origin, `/api/memory/${hidden}/history`, alice.session)).status).toBe(404);
			await daemon.stop();
			const db = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
			try {
				expect(db.query("SELECT status FROM org_jobs WHERE kind='supersede-audience-repair'").all()).toEqual([
					{ status: "complete" },
				]);
				expect(db.query("SELECT COUNT(*) AS n FROM memories WHERE superseded_by=?").get(hidden)).toEqual({ n: 0 });
			} finally {
				db.close();
			}
		} else repairJob = await completedRepairJob(daemon.origin, fixture.admin);
		const normalize = (raw: string) => [...names].reduce((value, [id, name]) => value.replaceAll(id, name), raw);
		return {
			refusals,
			carolRecords,
			repairJob,
			probes: Object.fromEntries(
				Object.entries(probes).map(([name, probe]) => [name, { status: probe.status, raw: normalize(probe.raw) }]),
			),
		};
	} finally {
		await daemon.dispose();
	}
}

test("supersede responses are byte-identical with and without a formerly hidden superseder", async () => {
	const hidden = await supersedeWorld(true);
	const control = await supersedeWorld(false);
	expect(hidden.refusals).toEqual(
		[0, 1, 2].map(() => ({
			status: 409,
			body: expect.objectContaining({
				status: "supersede_narrows_audience",
				error: "superseded_by must be readable by every reader of the memory",
			}),
		})),
	);
	expect(control.probes.route?.status).toBe(200);
	expect(control.probes.remember?.status).toBe(200);
	expect(hidden.probes).toEqual(control.probes);
	expect(hidden.repairJob).toEqual(control.repairJob);
	expect(hidden.carolRecords).toEqual(
		expect.arrayContaining([
			{ event: "supersede_detached", reason: "repair", supersedes: "<repair>" },
			expect.objectContaining({ event: "supersede_detached", supersedes: "<route>" }),
			expect.objectContaining({ event: "supersede_detached", supersedes: "<remember>" }),
		]),
	);
	expect(hidden.carolRecords).toHaveLength(3);
}, 360_000);

test("remember refuses a superseder that is narrower than its predecessor", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.create(daemon, "single", false);
		const alice = fixture.user("alice");
		const carol = fixture.user("carol");
		const predecessor = await fixture.remember(alice, "Public predecessor for classified remember");
		const sessionKey = `hr-supersede-${crypto.randomUUID()}`;
		await fixture.thread(carol, sessionKey, "HR session evidence for a narrowing remember");
		await fixture.classify("session", sessionKey, carol.agentId);
		const before = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		const count = () => before.query("SELECT COUNT(*) AS n FROM memories").get();
		const initial = count();
		try {
			const refused = await request(
				daemon.origin,
				"/api/memory/remember",
				carol.connector,
				"POST",
				{
					content: "HR replacement through remember",
					project: "atlas",
					agentId: carol.agentId,
					visibility: "private",
					supersedes: predecessor,
				},
				{ "x-signet-session-key": sessionKey },
			);
			expect(refused.status, JSON.stringify(refused.body)).toBe(409);
			expect(refused.body).toEqual({
				error: "supersedes target rejected: supersede_narrows_audience",
				status: "supersede_narrows_audience",
			});
			expect(count()).toEqual(initial);
			expect(before.query("SELECT superseded_by FROM memories WHERE id=?").get(predecessor)).toEqual({
				superseded_by: null,
			});
		} finally {
			before.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 180_000);

test("HR audience writes preserve the original author and classification", async () => {
	const daemon = await OrgDaemon.create();
	try {
		const fixture = await Fixture.create(daemon, "single", false);
		const carol = fixture.user("carol");
		const memoryId = await fixture.remember(carol, "Allowed HR mutation evidence", true);
		const targetId = await fixture.remember(carol, "Allowed HR replacement", true);
		const writer = await mutationKey(fixture, fixture.user("audra").session);
		const reason = "allowed mutation";
		const beforeDb = new Database(join(daemon.workspace, "data/signet.db"), { readonly: true });
		try {
			const provenance = beforeDb.query("SELECT author_user_id,compartment_id FROM memories WHERE id=?").get(memoryId);
			for (const patch of [{ tags: "allowed" }, { importance: 0.2 }, { pinned: true }, { pinned: false }])
				success(
					await request(daemon.origin, `/api/memory/${memoryId}`, writer, "PATCH", { reason, ...patch }),
					"allowed patch",
				);
			for (const name of ["memory_modify", "memory_forget", "memory_recover"]) {
				const reply = await request(daemon.origin, "/mcp?agentId=default", writer, "POST", {
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: {
						name,
						arguments: { id: memoryId, reason, ...(name === "memory_modify" ? { tags: "mcp-allowed" } : {}) },
					},
				});
				expect(reply.status).toBe(200);
				expect(JSON.stringify(reply.body)).not.toContain('"isError":true');
				expect(JSON.stringify(reply.body)).toContain(
					name === "memory_modify" ? "updated" : name === "memory_forget" ? "deleted" : "recovered",
				);
			}
			success(
				await request(daemon.origin, `/api/memories/${memoryId}/supersede`, writer, "POST", {
					reason,
					superseded_by: targetId,
				}),
				"allowed supersede",
			);
			expect(beforeDb.query("SELECT author_user_id,compartment_id FROM memories WHERE id=?").get(memoryId)).toEqual(
				provenance,
			);
			expect(record(provenance).author_user_id).toBe(carol.id);
			expect(
				beforeDb.query("SELECT tags,importance,pinned,is_deleted,superseded_by FROM memories WHERE id=?").get(memoryId),
			).toEqual({ tags: "mcp-allowed", importance: 0.2, pinned: 0, is_deleted: 0, superseded_by: targetId });
		} finally {
			beforeDb.close();
		}
	} finally {
		await daemon.dispose();
	}
}, 120_000);
