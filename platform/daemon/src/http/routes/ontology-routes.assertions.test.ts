import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { initTestDbAccessor } from "../../../test-support/joined-accessor";
import { seedUserSession } from "../../../test-support/reader-scope";
import { getSyncDbAccessor } from "../../../legacy-sync/db-accessor-sync";
import { bindPrincipalAccess } from "../../auth/agent-access";
import { createApiKey } from "../../auth/api-keys";
import { readOrganization } from "../../auth/organization-store";
import { legacyPrincipal, localPrincipal, type Principal } from "../../auth/principal";
import { closeDbAccessor, getDbAccessor } from "../../db/owner/accessor";
import { DbOwnerDeadlineError, DbOwnerError } from "../../db/owner/client";
import { closeDbOwner, getDbOwner } from "../../db/owner/runtime";
import { ownerReadAll } from "../../db/owner/sql";
import { registerGlobalMiddleware } from "../server/middleware";
import { registerOntologyRoutes } from "./ontology-routes";

const NOW = "2026-11-25T00:00:00.000Z";
const ASSERTIONS = "/api/ontology/assertions";
const PRIVATE = 9;
const evidence = [{ source_ref: "memory:seen", quote: "port is open" }];
const created = { entity_id: "port", predicate: "claims", content: "The port is open.", evidence };

describe("assertion write access", () => {
	let dir = "";

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "signet-assertion-access-"));
		await initTestDbAccessor(join(dir, "signet.db"));
		getSyncDbAccessor().withWriteTx((db) => {
			db.exec(
				`INSERT INTO users(id,username,display_name,role,created_at,updated_at) VALUES('outsider','outsider','outsider','member','${NOW}','${NOW}'),('audience','audience','audience','member','${NOW}','${NOW}');
				UPDATE agents SET kind='organization' WHERE id='default';
				INSERT INTO classifications(id,name,created_at,updated_at) VALUES('cls_private','Private','${NOW}','${NOW}');
				INSERT INTO classification_audience VALUES('cls_private','user','audience');
				INSERT INTO compartments(id,key,created_at) VALUES(${PRIVATE},'cls_private','${NOW}');
				INSERT INTO compartment_members VALUES(${PRIVATE},'cls_private');
				INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,created_at,updated_at) VALUES('port','Port','port','system','default','${NOW}','${NOW}');
				INSERT INTO entity_aspects(id,entity_id,agent_id,name,canonical_name,created_at,updated_at) VALUES('state','port','default','state','state','${NOW}','${NOW}');
				INSERT INTO entity_attributes(id,aspect_id,agent_id,kind,content,normalized_content,status,claim_key,created_at,updated_at) VALUES('claim','state','default','attribute','open','open','active','port','${NOW}','${NOW}');
				INSERT INTO memories(id,content,agent_id,memory_kind,created_at,updated_at) VALUES('seen','The port is open.','default','episodic','${NOW}','${NOW}')`,
			);
			for (const [id, label] of [
				["linked", null],
				["replaced", null],
				["archived", null],
				["restricted", PRIVATE],
			] as const)
				db.prepare(
					`INSERT INTO epistemic_assertions(id,agent_id,subject_entity_id,predicate,content,normalized_content,asserted_at,created_by,created_at,updated_at,compartment_id)
					VALUES(?,'default','port','believes',?,?,'${NOW}','test','${NOW}','${NOW}',?)`,
				).run(id, `${id} remark`, `${id} remark`, label);
		});
	});
	afterEach(async () => {
		await closeDbOwner();
		await closeDbAccessor();
		rmSync(dir, { recursive: true, force: true });
	});

	function app(principal: Principal, organization: Awaited<ReturnType<typeof readOrganization>> | null): Hono {
		const routes = new Hono();
		registerGlobalMiddleware(routes);
		routes.use("*", async (c, next) => {
			c.set("principal", principal);
			c.set("organization", organization);
			await next();
		});
		registerOntologyRoutes(routes);
		return routes;
	}

	function keyApp(allowedProjects?: readonly string[]): Hono {
		const { id } = createApiKey(getDbAccessor(), {
			name: "writer",
			role: "operator",
			agentId: "default",
			allowedProjects,
		});
		return legacyApp(`api-key:${id}`);
	}

	function legacyApp(sub: string): Hono {
		return app(legacyPrincipal({ sub, role: "operator", scope: { agent: "default" }, iat: 0, exp: 0 }), null);
	}

	async function organizationApp(): Promise<Hono> {
		seedUserSession("outsider", "outsider");
		const principal: Principal = {
			...localPrincipal(),
			kind: "user",
			userId: "outsider",
			role: "member",
			permissions: new Set(["recall", "modify"]),
			credential: { kind: "session", id: "outsider" },
			sessionId: "outsider",
		};
		bindPrincipalAccess(principal, {
			agentModel: "single",
			personalAgentsSelfService: true,
			organizationAgentId: "default",
			personalAgentId: null,
			defaultReadAgentId: "default",
			agents: [{ id: "default", kind: "organization", owner_user_id: null, owner_group_id: null, archived_at: null }],
		});
		getSyncDbAccessor().withWriteTx((db) => db.exec("UPDATE organization SET agent_model='single' WHERE id=1"));
		return app(principal, await readOrganization());
	}

	async function post(
		routes: Hono,
		path: string,
		body: object,
	): Promise<{ status: number; body: { id?: string; error?: string } }> {
		const response = await routes.request(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		return { status: response.status, body: await response.json() };
	}

	const stored = async () =>
		ownerReadAll<{ id: string; compartment_id: number | null }>(
			await getDbOwner(),
			"SELECT * FROM epistemic_assertions ORDER BY id",
			[],
			{ operation: "test.assertions", deadlineMs: 3000 },
		);

	function writes(id: { link: string; supersede: string; archive: string }) {
		return [
			["link", `${ASSERTIONS}/${id.link}/link-claim`, { attribute_id: "claim" }],
			["supersede", `${ASSERTIONS}/${id.supersede}/supersede`, { content: "The port stays open.", evidence }],
			["archive", `${ASSERTIONS}/${id.archive}/archive`, {}],
		] as const;
	}

	test.each([
		["a token", async () => legacyApp("writer")],
		["an API key", async () => keyApp()],
		["an organization user outside the audience", organizationApp],
	] as const)("%s writes under an agent-wide classification and the rows get its label", async (_name, open) => {
		const routes = await open();
		getSyncDbAccessor().withWriteTx((db) =>
			db.exec(
				`INSERT INTO classification_assignments(classification_id,agent_id,target_kind,target_id,applied_at) VALUES('cls_private','default','agent','*','${NOW}')`,
			),
		);
		const label = async (id: string | undefined) => (await stored()).find((row) => row.id === id)?.compartment_id;
		const made = await post(routes, ASSERTIONS, created);
		expect([made.status, await label(made.body.id)]).toEqual([201, PRIVATE]);
		const labels = { link: PRIVATE, supersede: PRIVATE, archive: null };
		for (const [name, path, body] of writes({ link: "linked", supersede: "replaced", archive: "archived" })) {
			const answer = await post(routes, path, body);
			expect([name, answer.status, await label(answer.body.id)]).toEqual([name, 200, labels[name]]);
		}

		const before = await stored();
		for (const [, path, body] of writes({ link: "restricted", supersede: "restricted", archive: "restricted" }))
			expect(await post(routes, path, body)).toEqual({ status: 404, body: { error: "assertion was not found" } });
		expect(await stored()).toEqual(before);
	});

	describe("quotes that are not plain text", () => {
		const text = "The port 🚢 is open. Mark \ufdd0n stays.";
		const path = "/vault/\ufdd0.md";
		const quotes = [
			["cut after half an emoji", "The port \ud83d"],
			["cut before half an emoji", "\udea2 is open"],
			["a noncharacter", "Mark \ufdd0n stays"],
		] as const;
		const sources = [
			["memory", "memory:odd"],
			["transcript", "transcript:odd"],
			["artifact", `artifact:${path}`],
			["artifact session", "artifact:odd-\ufdd0"],
		] as const;

		beforeEach(() =>
			getSyncDbAccessor().withWriteTx((db) => {
				db.prepare(
					"INSERT INTO memories(id,content,agent_id,memory_kind,created_at,updated_at) VALUES('odd',?,'default','episodic',?,?)",
				).run(text, NOW, NOW);
				db.prepare(
					"INSERT INTO session_transcripts(session_key,content,agent_id,created_at,updated_at) VALUES('odd',?,'default',?,?)",
				).run(`User: ${text}`, NOW, NOW);
				db.prepare(
					"INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,content,captured_at,updated_at) VALUES('default',?,'x','note','odd-\ufdd0','odd',?,?,?)",
				).run(path, text, NOW, NOW);
			}),
		);

		test.each(sources)("%s evidence is matched unit by unit", async (_name, reference) => {
			const routes = app(localPrincipal(), null);
			for (const [name, quote] of quotes) {
				const body = { ...created, evidence: [{ source_ref: reference, quote }] };
				const made = await post(routes, ASSERTIONS, body);
				expect([name, made.status, made.body.error]).toEqual([name, 201, undefined]);
				const next = await post(routes, `${ASSERTIONS}/${made.body.id}/supersede`, body);
				expect([name, next.status, next.body.error]).toEqual([name, 200, undefined]);
			}
			const absent = { ...created, evidence: [{ source_ref: reference, quote: "The port \ud83e" }] };
			expect(await post(routes, ASSERTIONS, absent)).toEqual({
				status: 409,
				body: { error: "Evidence quote no longer matches its source" },
			});
		});
	});

	test.each([new DbOwnerError("DB_OWNER_QUEUE_FULL", "DB owner queue is full"), new DbOwnerDeadlineError("write")])(
		"an assertion write the owner cannot take answers 503: $code",
		async (unavailable) => {
			const routes = app(localPrincipal(), null);
			const owner = await getDbOwner();
			const submit = owner.submit.bind(owner);
			const spy = spyOn(owner, "submit").mockImplementation((request, options) => {
				if (request.kind === "domain") throw unavailable;
				return submit(request, options);
			});
			const response = await routes.request(ASSERTIONS, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(created),
			});
			spy.mockRestore();
			expect([response.status, response.headers.get("retry-after"), await response.json()]).toEqual([
				503,
				"1",
				{ error: unavailable.message, code: unavailable.code, retryable: true },
			]);
		},
	);

	test("an API key limited to projects cannot write assertions", async () => {
		const routes = keyApp(["alpha"]);
		const before = await stored();
		const refused = { status: 403, body: { error: "project_scope_unsupported" } };
		expect(await post(routes, ASSERTIONS, created)).toEqual(refused);
		for (const [, path, body] of writes({ link: "linked", supersede: "replaced", archive: "archived" }))
			expect(await post(routes, path, body)).toEqual(refused);
		expect(await stored()).toEqual(before);
	});
});
