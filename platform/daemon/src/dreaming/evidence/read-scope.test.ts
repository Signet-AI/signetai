import { initTestDbAccessor as initDbAccessor } from "../../../test-support/joined-accessor";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import * as contentReads from "../../recall/scope/content-read";
import { getDreamingReviewedEvidence } from "./reviews";
import { getDreamingEvidenceExclusions } from "../passes/dreaming";
import { createDreamingAgentTools } from "../tools/agent-tools";
import { Hono } from "hono";
import { bindPrincipalAccess } from "../../auth/agent-access";
import { readOrganization } from "../../auth/organization-store";
import { rolePermissions, type Principal } from "../../auth/principal";
import { registerPipelineRoutes } from "../../http/routes/pipeline-routes";
import { dreamingLiveEvents } from "../passes/live-events";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { MAX_DB_OWNER_FOREGROUND_JOBS } from "../../db/owner/client";
import { getDbOwner, getDbOwnerForAccessor } from "../../db/owner/runtime";
import type { ReadScope } from "../../recall/scope/read-scope";
import { memberPrincipal, readerScope, seedUserSession } from "../../../test-support/reader-scope";
import { getActiveDreamingPasses, getDreamingPass, getDreamingPasses, getDreamingToolCalls } from "../passes/dreaming";
import { listDreamingAttention, createDreamingCapabilities } from "../operations/capabilities";
import { readDreamingPassRecord } from "../passes/runbook";
import { zoomDreamingHistory } from "../passes/history";

let dir = "";
let scope: ReadScope;
let audience: ReadScope;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "dream-read-scope-"));
	await initDbAccessor(join(dir, "test.db"), { agentsDir: dir });
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			"INSERT INTO agents(id,name,created_at,updated_at) VALUES ('agent-a','A','now','now'),('agent-b','B','now','now')",
		).run();
		db.prepare("INSERT INTO compartments(id,key) VALUES(1,'hidden')").run();
		db.prepare("INSERT INTO classifications(id,name,created_at) VALUES('cls_hidden','Hidden','now')").run();
		db.prepare("INSERT INTO compartment_members(compartment_id,classification_id) VALUES(1,'cls_hidden')").run();
		db.prepare(
			"INSERT INTO classification_audience(classification_id,principal_kind,principal_id) VALUES('cls_hidden','user','hr')",
		).run();
		db.prepare(
			"INSERT INTO dreaming_passes(id,agent_id,status,mode,created_at,runbook_json,compartment_id) VALUES('visible','agent-b','running','incremental','2026-01-01','{}',NULL),('hidden','agent-b','running','incremental','2026-01-02','{}',1)",
		).run();
		db.prepare(
			"INSERT INTO dreaming_tool_calls(id,agent_id,pass_id,sequence,tool_name,input_json,output_json,success,latency_ms) VALUES('hidden-call','agent-b','hidden',1,'search_evidence','{}','{}',1,1)",
		).run();
		db.prepare(
			"INSERT INTO dreaming_attention(id,agent_id,kind,subject_ref,details_json,priority,compartment_id) VALUES('visible-attention','agent-b','hygiene','visible','{}',1,NULL),('hidden-attention','agent-b','hygiene','hidden','{}',100,1)",
		).run();
		db.prepare(
			"INSERT INTO dreaming_history_nodes(agent_id,scope_key,level,idx,pass_id,text,compartment_id) VALUES('agent-b','agent-b',0,0,'hidden','secret',1)",
		).run();
	});
	scope = readerScope({ reach: { kind: "all" }, compartments: [], projects: null }, memberPrincipal("outsider"));
	audience = readerScope({ reach: { kind: "all" }, compartments: [1], projects: null }, memberPrincipal("hr"));
});
afterEach(async () => {
	dreamingLiveEvents.reset();
	await closeDbAccessor();
	rmSync(dir, { recursive: true, force: true });
});
test("stored pass reads enforce label and reach before limits and child logs", async () => {
	const accessor = getDbAccessor();
	expect((await getDreamingPasses(accessor, "agent-a", 1, scope)).map((p) => p.id)).toEqual(["visible"]);
	expect((await getActiveDreamingPasses(accessor, "agent-a", { readScope: scope })).map((p) => p.id)).toEqual([
		"visible",
	]);
	expect(await getDreamingPass(accessor, "agent-a", "hidden", { readScope: scope })).toBeNull();
	expect(await getDreamingToolCalls(accessor, "agent-a", "hidden", scope)).toEqual([]);
	expect(await readDreamingPassRecord(await getDbOwnerForAccessor(accessor), "agent-a", "hidden", scope)).toBeNull();
	expect((await getDreamingPasses(accessor, "agent-a", 1, audience)).map((p) => p.id)).toEqual(["hidden"]);
	expect((await getDreamingToolCalls(accessor, "agent-a", "hidden", audience)).map((c) => c.id)).toEqual([
		"hidden-call",
	]);
	expect(
		await getDreamingPass(accessor, "agent-a", "hidden", {
			readScope: { ...audience, reach: { kind: "own", agentId: "agent-a" } },
		}),
	).toBeNull();
});
test("optional review metadata cannot shorten a SQL-admitted Dreaming page", async () => {
	const metadata = spyOn(contentReads, "contentRead").mockResolvedValueOnce({ op: "dream_pass_review", result: [] });
	try {
		const page = await getDreamingPasses(getDbAccessor(), "agent-a", 1, { ...scope, organizationMode: true });
		expect(page.map((pass) => pass.id)).toEqual(["visible"]);
	} finally {
		metadata.mockRestore();
	}
});

test("Dreaming review pages fail closed for project-restricted scopes", async () => {
	const accessor = getDbAccessor();
	const organizationScope = { ...scope, organizationMode: true };
	for (const limit of [1, 2, 10]) {
		const page = await getDreamingPasses(accessor, "agent-a", limit, organizationScope);
		expect(page).toMatchObject([{ id: "visible", author: { kind: "system", name: "Dreaming" } }]);
		expect(await getDreamingPasses(accessor, "agent-a", limit, { ...organizationScope, projects: ["atlas"] })).toEqual(
			[],
		);
		expect(
			await getDreamingPasses(accessor, "agent-a", limit, {
				...organizationScope,
				compartments: [1],
				projects: ["atlas"],
			}),
		).toEqual([]);
	}
});

test("attention lists apply audience and reach before priority limit", async () => {
	const accessor = getDbAccessor();
	expect(await listDreamingAttention(accessor, { limit: 1, readScope: scope })).toMatchObject([
		{ id: "visible-attention" },
	]);
	expect(await listDreamingAttention(accessor, { limit: 1, readScope: audience })).toMatchObject([
		{ id: "hidden-attention" },
	]);
	expect(await listDreamingAttention(accessor, { readScope: { ...audience, projects: ["atlas"] } })).toEqual([]);
});
test("history zoom hides classified nodes and records while admitting their audience", async () => {
	const input = { agentId: "agent-b", scopeKey: "agent-b", allowedScopes: ["agent-b"], id: 0, n: 1 };
	expect(await zoomDreamingHistory(getDbAccessor(), { ...input, readScope: scope })).toEqual({
		ok: false,
		error: "No line 0+1.",
	});
	expect(await zoomDreamingHistory(getDbAccessor(), { ...input, readScope: audience })).toMatchObject({
		ok: true,
		record: { passId: "hidden" },
	});
});
test("public history ordinals ignore hidden sequence gaps and inherit pass visibility", async () => {
	await getDbAccessor().withWriteTxAsync((db) =>
		db.exec(
			"INSERT INTO dreaming_history_nodes(agent_id,scope_key,level,idx,pass_id,text) VALUES('agent-b','agent-b',0,100,'visible','public history'); UPDATE dreaming_history_nodes SET compartment_id=NULL WHERE pass_id='hidden'",
		),
	);
	const input = { agentId: "agent-b", scopeKey: "agent-b", allowedScopes: ["agent-b"], id: 0, n: 1, readScope: scope };
	const before = await zoomDreamingHistory(getDbAccessor(), input);
	expect(before).toMatchObject({ ok: true, record: { passId: "visible" } });
	await getDbAccessor().withWriteTxAsync((db) =>
		db.exec(
			"UPDATE dreaming_history_nodes SET idx=99 WHERE pass_id='hidden'; UPDATE dreaming_history_nodes SET rowid=rowid+1000",
		),
	);
	expect(await zoomDreamingHistory(getDbAccessor(), input)).toEqual(before);
	expect(await zoomDreamingHistory(getDbAccessor(), { ...input, readScope: audience })).toMatchObject({
		ok: true,
		record: { passId: "hidden" },
	});
});

test("public evidence search excludes classified sources before its limit", async () => {
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			"INSERT INTO memories(id,agent_id,content,type,memory_kind,created_at,updated_at,compartment_id) VALUES('visible-memory','agent-b','public release','fact','episodic','2026-01-01','2026-01-01',NULL),('hidden-memory','agent-b','secret release','fact','episodic','2026-01-02','2026-01-02',1)",
		).run();
	});
	const invoke = async (readScope: ReadScope) => {
		const tool = createDreamingCapabilities({
			accessor: getDbAccessor(),
			agentId: "agent-b",
			actor: "test",
			readScope,
		}).find((t) => t.id === "search_evidence");
		if (!tool) throw new Error("missing evidence capability");
		return tool.invoke({ agentId: "agent-b", query: "release", limit: 1 });
	};
	expect(await invoke(scope)).toMatchObject({ ok: true, items: [{ id: "visible-memory" }] });
	expect(await invoke(audience)).toMatchObject({ ok: true, items: [{ id: "hidden-memory" }] });
});

function orgApp(
	userId: string,
	permissions: Principal["permissions"] = rolePermissions("admin"),
	organization?: Awaited<ReturnType<typeof readOrganization>>,
): Hono {
	seedUserSession(userId, `test-${userId}`, "admin");
	const principal: Principal = {
		kind: "user",
		userId,
		role: "admin",
		permissions,
		compliance: false,
		groupIds: [],
		credential: { kind: "session", id: `test-${userId}` },
		sessionId: null,
		deviceId: null,
		harness: null,
		boundAgentId: null,
		allowedProjects: null,
	};
	bindPrincipalAccess(principal, {
		agentModel: "single",
		personalAgentsSelfService: false,
		organizationAgentId: "default",
		personalAgentId: null,
		defaultReadAgentId: "default",
		agents: [
			{ id: "default", kind: "organization", owner_user_id: null, owner_group_id: null, archived_at: null },
			{ id: "agent-b", kind: "personal", owner_user_id: "other", owner_group_id: null, archived_at: null },
		],
	});
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("principal", principal);
		c.set("organization", organization ?? (await readOrganization()));
		await next();
	});
	registerPipelineRoutes(app);
	return app;
}

test("Dreaming GET routes retain base permissions with modify-only tool discovery", async () => {
	const member = orgApp("outside", new Set(["recall", "modify"]));
	for (const path of [
		"/api/dream/status",
		"/api/dream/passes/active",
		"/api/dream/passes/visible/tools",
		"/api/dream/passes/visible/policy",
		"/api/dream/passes/visible/events",
	]) {
		const response = await member.request(path);
		expect(response.status).toBe(403);
		if (response.body) await response.body.cancel();
	}
	expect((await member.request("/api/dream/tools")).status).toBe(200);
	expect((await orgApp("outside").request("/api/dream/status")).status).toBe(200);
});

test("organization diagnostic aggregates omit unscoped corpus state", async () => {
	const app = orgApp("outside");
	const paths = [
		"/api/status/workspace",
		"/api/diagnostics",
		"/api/diagnostics/storage",
		"/api/pipeline/status",
		"/api/diagnostics/transcripts",
		"/api/diagnostics/workloads",
		"/api/diagnostics/openclaw",
	];
	const snapshot = async () => {
		const result: unknown[] = [];
		const status = await (await app.request("/api/status")).json();
		expect(status).toMatchObject({
			status: "running",
			content: { status: "unavailable", reason: "scoped_totals_omitted" },
		});
		for (const field of ["activeSessions", "bypassedSessions", "sessions", "health", "resources", "embedding"])
			expect(status).not.toHaveProperty(field);
		const { transcripts, ...rest } = status;
		if (transcripts)
			expect(transcripts).toEqual({
				capture: { scope: "own", quarantined: 0, stuckSessions: 0, waiting: 0, dropped: 0 },
			});
		result.push(rest);
		for (const path of paths) {
			const response = await app.request(path);
			expect(response.status).toBe(200);
			const body: unknown = await response.json();
			expect(body).toMatchObject({ status: "unavailable", reason: "scoped_totals_omitted" });
			result.push(body);
		}
		return JSON.stringify(result);
	};
	const before = await snapshot();
	getDbAccessor().withWriteTx((db) =>
		db.exec("UPDATE dreaming_passes SET tokens_consumed=99999,summary='hidden diagnostic text' WHERE id='hidden'"),
	);
	expect(await snapshot()).toBe(before);
});

test.each(["slow", "full"])("organization status leaves out capture counts while the database is %s", async (state) => {
	const organization = await readOrganization();
	const app = orgApp("outside", undefined, organization);
	const owner = await getDbOwner();
	const pid = owner.health().pid;
	if (typeof pid !== "number" || pid === process.pid) throw new Error("the DB owner must run in its own process");
	const queued: Promise<unknown>[] = [];
	process.kill(pid, "SIGSTOP");
	let response: Response;
	try {
		if (state === "full")
			for (let job = 0; job < MAX_DB_OWNER_FOREGROUND_JOBS; job++) {
				const { result } = owner.submit(
					{ kind: "sleep", durationMs: 0 },
					{ operation: "test.fill", lane: "write", workloadClass: "foreground", deadlineMs: 10_000 },
				);
				queued.push(result.catch(() => {}));
			}
		response = await app.request("/api/status");
	} finally {
		process.kill(pid, "SIGCONT");
	}
	await Promise.all(queued);
	expect(response.status).toBe(200);
	const status = await response.json();
	expect(status).toMatchObject({ status: "running" });
	expect(status).not.toHaveProperty("transcripts");
});

test("organization routes hide pass existence and status changes, with audience SSE access", async () => {
	const app = orgApp("outside");
	const snapshot = async () =>
		Promise.all(
			["/api/dream/status", "/api/dream/passes/active"].map(async (path) => (await app.request(path)).json()),
		);
	const before = await snapshot();
	expect(JSON.stringify(before)).toContain("visible");
	expect(JSON.stringify(before)).not.toContain('"hidden"');
	const absent = await app.request("/api/dream/passes/absent/events");
	const hidden = await app.request("/api/dream/passes/hidden/events");
	expect(hidden.status).toBe(404);
	expect(await hidden.json()).toEqual(await absent.json());
	getDbAccessor().withWriteTx((db) =>
		db
			.prepare(
				"UPDATE dreaming_passes SET summary='changed secret',tokens_consumed=900,status='failed' WHERE id='hidden'",
			)
			.run(),
	);
	expect(await snapshot()).toEqual(before);
	const visible = await orgApp("hr").request("/api/dream/passes/hidden/events");
	expect(visible.status).toBe(200);
	const reader = visible.body?.getReader();
	if (!reader) throw new Error("missing event stream");
	const chunk = await reader.read();
	expect(new TextDecoder().decode(chunk.value)).toContain('"passId":"hidden"');
	await reader.cancel();
	dreamingLiveEvents.reset();
});

test("an open organization stream stops before sending newly hidden events", async () => {
	const app = orgApp("outside");
	dreamingLiveEvents.startPass({ passId: "visible", agentId: "agent-b", mode: "incremental" });
	const response = await app.request("/api/dream/passes/visible/events?agentId=agent-b");
	expect(response.status).toBe(200);
	const reader = response.body?.getReader();
	if (!reader) throw new Error("missing event stream");
	await reader.read();
	getDbAccessor().withWriteTx((db) =>
		db.prepare("UPDATE dreaming_passes SET compartment_id=1 WHERE id='visible'").run(),
	);
	dreamingLiveEvents.publish("visible", "assistant_delta", { delta: "new secret" });
	try {
		const next = await reader.read();
		expect(next.done).toBe(false);
		expect(new TextDecoder().decode(next.value)).toContain("event: overflow");
		expect(await reader.read()).toMatchObject({ done: true });
	} finally {
		await reader.cancel();
	}
	dreamingLiveEvents.reset();
});

test("scoped Dreaming SSE emits overflow before closing a saturated pending queue", async () => {
	dreamingLiveEvents.startPass({ passId: "visible", agentId: "agent-b", mode: "incremental" });
	const response = await orgApp("outside").request("/api/dream/passes/visible/events?agentId=agent-b");
	const reader = response.body?.getReader();
	if (!reader) throw new Error("missing stream");
	await reader.read();
	for (let index = 0; index < 300; index++)
		dreamingLiveEvents.publish("visible", "assistant_delta", { delta: "queued" });
	let text = "";
	for (;;) {
		const next = await reader.read();
		if (next.done) break;
		text += new TextDecoder().decode(next.value);
	}
	expect(text).toContain("event: overflow");
});

test("head, review attention, and graph capabilities preserve visible results when hidden content changes", async () => {
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			"INSERT INTO memories(id,agent_id,content,type,memory_kind,created_at,updated_at,review_after,compartment_id) VALUES('public-due','agent-b','public deadline','fact','episodic','2026-01-01','2026-01-01','2026-01-01',NULL),('hidden-due','agent-b','secret deadline','fact','episodic','2026-01-01','2026-01-01','2025-01-01',1)",
		).run();
		db.prepare(
			"INSERT INTO entities(id,agent_id,name,canonical_name,entity_type,created_at,updated_at,compartment_id) VALUES('public-entity','agent-b','Public System','public system','project','now','now',NULL),('secret-entity','agent-b','Secret System','secret system','project','now','now',1)",
		).run();
		db.prepare(
			"INSERT INTO memory_head_entries(id,agent_id,entry_id,canonical_text,entry_hash,status,first_revision,last_revision,created_at,updated_at,compartment_id) VALUES('public-head-row','agent-b','public-head','Public head','a','active',1,1,'now','now',NULL),('secret-head-row','agent-b','secret-head','Secret head','b','active',1,1,'now','now',1)",
		).run();
	});
	const invoke = async (readScope: ReadScope, id: string, input: Record<string, unknown> = {}) => {
		const tool = createDreamingAgentTools({
			accessor: getDbAccessor(),
			agentId: "agent-b",
			allowedAgentIds: ["agent-b"],
			actor: "test",
			readScope,
		}).find((tool) => tool.name === id);
		if (!tool) throw new Error("missing capability");
		const result = await tool.execute("test", { agentId: "agent-b", ...input });
		const text = result.content[0];
		if (text?.type !== "text") throw new Error("missing text result");
		const parsed: unknown = JSON.parse(text.text);
		return parsed;
	};
	expect(await invoke(scope, "search_entities", { limit: 1 })).toMatchObject({
		ok: true,
		items: [{ id: "public-entity" }],
	});
	expect(await invoke(scope, "get_entity", { entityId: "secret-entity" })).toMatchObject({
		ok: false,
		error: "Entity not found",
	});
	expect(await invoke(audience, "get_entity", { entityId: "secret-entity" })).toMatchObject({
		ok: true,
		entity: { id: "secret-entity" },
	});
	const head = await invoke(scope, "memory_head_read");
	expect(head).toMatchObject({ ok: true, head: { content: "- Public head" } });
	expect(await invoke(audience, "memory_head_read")).toMatchObject({
		ok: true,
		head: { content: "- Public head\n- Secret head" },
	});
	expect(
		await listDreamingAttention(getDbAccessor(), { kind: "review_due", limit: 1, readScope: scope }),
	).toMatchObject([{ id: "public-due" }]);
	expect(
		await listDreamingAttention(getDbAccessor(), { kind: "review_due", limit: 1, readScope: audience }),
	).toMatchObject([{ id: "hidden-due" }]);
	getDbAccessor().withWriteTx((db) =>
		db
			.prepare("UPDATE memory_head_entries SET canonical_text='Changed secret head' WHERE entry_id='secret-head'")
			.run(),
	);
	expect(await invoke(scope, "memory_head_read")).toEqual(head);
	const app = orgApp("outside");
	const read = await app.request("/api/dream/tools/get_entity", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ input: { agentId: "agent-b", entityId: "public-entity" } }),
	});
	expect(await read.json()).toMatchObject({ ok: true, entity: { id: "public-entity" } });
	const { getDreamingQualityReport } = await import("../../ontology/graph/quality");
	expect(await (await app.request("/api/dream/quality")).json()).toEqual({ agentId: "default", unavailable: true });
	expect(await (await orgApp("hr").request("/api/dream/quality")).json()).toEqual({
		agentId: "default",
		unavailable: true,
	});
	const persons = getSyncDbAccessor().withReadDb((db) =>
		Number(db.prepare("SELECT COUNT(*) AS n FROM entities WHERE person_user_id IS NOT NULL").get()?.n),
	);
	const quality = await getDreamingQualityReport(getDbAccessor(), "agent-a", scope);
	expect(quality).toMatchObject({
		graphGarbageRate: { totalEntities: 1 + persons },
		structureQuality: { totalEntities: 1 + persons },
	});
	expect(await getDreamingQualityReport(getDbAccessor(), "agent-a", audience)).toMatchObject({
		graphGarbageRate: { totalEntities: 2 + persons },
	});
});

test("exclusion and reviewed-evidence logs inherit the stored pass audience", async () => {
	getDbAccessor().withWriteTx((db) => {
		for (const pass of ["visible", "hidden"]) {
			db.prepare(
				"INSERT INTO dreaming_evidence_exclusions(agent_id,source_kind,source_id,reason,pass_id) VALUES('agent-b','memory',?,'test',?)",
			).run(pass, pass);
			db.prepare(
				"INSERT INTO dreaming_evidence_reviews(agent_id,source_kind,source_id,source_captured_at,source_revision,reason,pass_id) VALUES('agent-b','memory',?,'now','now','test',?)",
			).run(pass, pass);
		}
	});
	expect(await getDreamingEvidenceExclusions(getDbAccessor(), "agent-a", scope)).toMatchObject([
		{ sourceId: "visible" },
	]);
	expect(await getDreamingReviewedEvidence(scope)).toMatchObject([{ sourceId: "visible" }]);
	expect(await getDreamingEvidenceExclusions(getDbAccessor(), "agent-a", audience)).toHaveLength(2);
	expect(await getDreamingReviewedEvidence(audience)).toHaveLength(2);
});

test("artifact aliases, deduplication, and transcript suppression cannot observe hidden rows", async () => {
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			"INSERT INTO memory_artifacts(agent_id,source_path,source_node_id,source_sha256,source_kind,source_id,session_key,session_id,session_token,content,captured_at,ended_at,updated_at,compartment_id) VALUES('agent-b','public-artifact','shared-node','same-sha','source_obsidian_markdown','vault',NULL,'artifact-session','artifact-token','public release','2026-01-01','2026-01-01','2026-01-01',NULL),('agent-b','secret-artifact','shared-node','same-sha','source_obsidian_markdown','vault',NULL,'artifact-session','artifact-token','secret release','2026-01-03','2026-01-03','2026-01-03',1),('agent-b','public-capture',NULL,'capture-sha','transcript',NULL,'hidden-session','hidden-session','capture-token','capture release','2026-01-02','2026-01-02','2026-01-02',NULL)",
		).run();
		db.prepare(
			"INSERT INTO session_transcripts(session_key,agent_id,content,harness,created_at,completed_at,compartment_id) VALUES('hidden-session','agent-b','hidden release','codex','2026-01-03','2026-01-03',1)",
		).run();
	});
	const invoke = async (readScope: ReadScope, input: Record<string, unknown>) => {
		const tool = createDreamingCapabilities({
			accessor: getDbAccessor(),
			agentId: "agent-b",
			actor: "test",
			readScope,
		}).find((t) => t.id === "search_evidence");
		if (!tool) throw new Error("missing capability");
		return tool.invoke({ agentId: "agent-b", ...input });
	};
	const before = await invoke(scope, { query: "release" });
	expect(before).toMatchObject({ ok: true, items: [{ id: "public-capture" }, { id: "public-artifact" }] });
	expect(await invoke(scope, { sourceRef: "artifact:shared-node" })).toMatchObject({
		ok: true,
		items: [{ id: "public-artifact" }],
	});
	expect(await invoke(audience, { sourceRef: "artifact:shared-node" })).toMatchObject({
		ok: true,
		items: [{ id: "secret-artifact" }],
	});
	getDbAccessor().withWriteTx((db) =>
		db
			.prepare("UPDATE memory_artifacts SET content='changed secret release' WHERE source_path='secret-artifact'")
			.run(),
	);
	expect(await invoke(scope, { query: "release" })).toEqual(before);
	expect(await invoke({ ...audience, reach: { kind: "own", agentId: "agent-a" } }, { query: "release" })).toMatchObject(
		{ ok: true, items: [] },
	);
});

test("pending agent classification hides passes and attention before label batches move", async () => {
	getDbAccessor().withWriteTx((db) =>
		db
			.prepare(
				"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES('job_pending','classify','pending',?,'now')",
			)
			.run(JSON.stringify({ id: "cls_hidden", target: { kind: "agent", agentId: "agent-b", id: "agent-b" } })),
	);
	expect(await getDreamingPasses(getDbAccessor(), "agent-a", 10, { ...scope, inFlightUserId: "outside" })).toEqual([]);
	expect(await listDreamingAttention(getDbAccessor(), { readScope: { ...scope, inFlightUserId: "outside" } })).toEqual(
		[],
	);
	expect(await getDreamingPasses(getDbAccessor(), "agent-a", 10, { ...audience, inFlightUserId: "hr" })).toHaveLength(
		2,
	);
});

test("aspect claims and hydrated counts scope before pagination", async () => {
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			"INSERT INTO entities(id,agent_id,name,canonical_name,entity_type,created_at,updated_at) VALUES('claim-entity','agent-b','Claim System','claim system','project','now','now')",
		).run();
		db.prepare(
			"INSERT INTO entity_aspects(id,agent_id,entity_id,name,canonical_name) VALUES('claim-aspect','agent-b','claim-entity','Configuration','configuration')",
		).run();
		db.prepare(
			"INSERT INTO entity_attributes(id,agent_id,aspect_id,kind,content,normalized_content,importance,compartment_id) VALUES('public-claim','agent-b','claim-aspect','attribute','Public configuration','public configuration',0.5,NULL),('secret-claim','agent-b','claim-aspect','attribute','Secret configuration','secret configuration',1,1)",
		).run();
	});
	const invoke = async (readScope: ReadScope, id: string, input: Record<string, unknown>) => {
		const tool = createDreamingCapabilities({
			accessor: getDbAccessor(),
			agentId: "agent-b",
			actor: "test",
			readScope,
		}).find((c) => c.id === id);
		if (!tool) throw new Error("missing capability");
		return tool.invoke({ agentId: "agent-b", entityId: "claim-entity", ...input });
	};
	expect(
		await invoke(scope, "list_aspect_claims", { aspectId: "claim-aspect", limit: 1, include: ["contradictions"] }),
	).toMatchObject({ ok: true, items: [{ id: "public-claim" }], contradictions: { items: [], count: 0 } });
	expect(await invoke(audience, "list_aspect_claims", { aspectId: "claim-aspect", limit: 1 })).toMatchObject({
		ok: true,
		items: [{ id: "secret-claim" }],
	});
	expect(await invoke(scope, "get_entity", { include: ["aspects"] })).toMatchObject({
		ok: true,
		attributeCount: 1,
		aspects: [{ attributeCount: 1 }],
	});
	expect(await invoke(audience, "get_entity", { include: ["aspects"] })).toMatchObject({
		ok: true,
		attributeCount: 2,
		aspects: [{ attributeCount: 2 }],
	});
});

test("Dreaming tools wait while a job relabels rows their scope can read", async () => {
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			"INSERT INTO memories(id,type,content,agent_id,visibility,created_at,updated_at) VALUES('m-relabel','fact','relabel evidence','agent-b','global','2026-01-01','2026-01-01')",
		).run();
	});
	const tools = createDreamingCapabilities({
		accessor: getDbAccessor(),
		agentId: "agent-b",
		actor: "test",
		mode: "incremental-content",
	});
	const search = () =>
		tools.find((tool) => tool.id === "search_evidence")?.invoke({ agentId: "agent-b", query: "relabel" });
	expect(await search()).toMatchObject({ ok: true });
	getDbAccessor().withWriteTx((db) => {
		db.prepare(
			`INSERT INTO org_jobs(id,kind,status,params_json,created_at,started_at) VALUES('job_relabel','classify','running','{"op":"enqueue","id":"cls_hidden","target":{"kind":"agent","id":"agent-b","agentId":"agent-b"}}','now','now')`,
		).run();
	});
	expect(await search()).toMatchObject({ ok: false, error: "classification_pending" });
	getDbAccessor().withWriteTx((db) => {
		db.prepare("UPDATE org_jobs SET status='complete',finished_at='later' WHERE id='job_relabel'").run();
	});
	expect(await search()).toMatchObject({ ok: true });
});
