import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssertionDraft,
	type AssertionOutcome,
	type DomainCommand,
	type DomainWriteHeader,
	type IsolationPrincipal,
	type ReadLimits,
	domainCall,
	open,
} from "@signet/core-binding";

const now = "2026-12-28T00:00:00.000Z";
const options = { now, networkFilesystem: false, lock: "external" } as const;
const limits: ReadLimits = { requestedReach: { kind: "own", agentId: "writer" }, projects: null };
const draft: AssertionDraft = {
	entityId: "subject",
	predicate: "claims",
	content: "The port is open.",
	evidence: '[{"quote":"open"}]',
	createdBy: "test",
};

type AssertionCommand = Extract<DomainCommand, { op: `ontology.${string}` }>;
type Write = (header: DomainWriteHeader, text: string) => AssertionCommand;

const writes: readonly (readonly [string, Write])[] = [
	[
		"create",
		(header, text) => ({
			op: "ontology.createAssertion",
			payload: { ...header, input: { limits, assertion: { ...draft, content: text } } },
		}),
	],
	[
		"link",
		(header, text) => ({
			op: "ontology.linkAssertion",
			payload: {
				...header,
				input: { limits, id: "stored", attributeId: text === "changed" ? "other-claim" : "claim" },
			},
		}),
	],
	[
		"archive",
		(header, text) => ({
			op: "ontology.archiveAssertion",
			payload: { ...header, input: { limits, id: "stored", archivedBy: "test", reason: text } },
		}),
	],
	[
		"supersede",
		(header, text) => ({
			op: "ontology.supersedeAssertion",
			payload: { ...header, input: { limits, id: "stored", replacement: { ...draft, content: text } } },
		}),
	],
];

function header(
	requestId: string,
	agentId = "writer",
	at = now,
	principal: IsolationPrincipal = { kind: "local" },
): DomainWriteHeader {
	return {
		requestId,
		now: at,
		deadlineMs: 5000,
		actor: { kind: "principal", principal },
		target: { kind: "agent", scope: { agentId, project: null, compartmentId: null, sessionKey: null } },
	};
}

describe("assertion writes", () => {
	const directory = mkdtempSync(join(tmpdir(), "core-assertions-"));
	const template = join(directory, "template.db");
	let copies = 0;

	beforeAll(() => {
		const handle = open(template, options);
		handle.connection().exec(
			`INSERT INTO agents(id,name,created_at,updated_at) VALUES('writer','writer','${now}','${now}'),('other','other','${now}','${now}');
			INSERT INTO entities(id,name,canonical_name,entity_type,agent_id,created_at,updated_at) VALUES('subject','Port','port','system','writer','${now}','${now}');
			INSERT INTO entity_aspects(id,entity_id,agent_id,name,canonical_name,created_at,updated_at) VALUES('aspect','subject','writer','state','state','${now}','${now}');
			INSERT INTO entity_attributes(id,aspect_id,agent_id,kind,content,normalized_content,status,claim_key,created_at,updated_at) VALUES
				('claim','aspect','writer','attribute','open','open','active','port','${now}','${now}'),('other-claim','aspect','writer','attribute','shut','shut','active','door','${now}','${now}');
			INSERT INTO epistemic_assertions(id,agent_id,subject_entity_id,predicate,content,normalized_content,asserted_at,created_by,created_at,updated_at)
				VALUES('stored','writer','subject','believes','It is open.','it is open.','${now}','test','${now}','${now}')`,
		);
		handle.close();
	});
	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	function workspace(): string {
		const path = join(directory, `${copies++}.db`);
		copyFileSync(template, path);
		return path;
	}

	function rows(handle: ReturnType<typeof open>) {
		const db = handle.connection();
		return {
			assertions: db.prepare("SELECT * FROM epistemic_assertions ORDER BY id").all(),
			citations: db.prepare("SELECT * FROM evidence_citations ORDER BY rowid").all(),
		};
	}

	const run = (handle: ReturnType<typeof open>, command: AssertionCommand): AssertionOutcome =>
		domainCall(handle, command.op, command.payload);

	test.each(writes)("%s answers a replay from its receipt and refuses another payload", (_name, write) => {
		const handle = open(workspace(), options);
		const first = run(handle, write(header("once"), "first"));
		expect(first.status).toBe("saved");
		const stored = rows(handle);
		expect(run(handle, write(header("once", "writer", "2026-12-28T00:05:00.000Z"), "first"))).toEqual(first);
		expect(() => run(handle, write(header("once"), "changed"))).toThrow(
			expect.objectContaining({ code: "REQUEST_ID_CONFLICT" }),
		);
		expect(rows(handle)).toEqual(stored);
		handle.close();
	});

	test.each(writes)("%s survives an owner killed between commit and reply", async (_name, write) => {
		const path = workspace();
		const command = write(header("crash"), "first");
		const child = Bun.spawn(
			[process.execPath, join(import.meta.dir, "fixtures", "killed-domain-write.ts"), path, JSON.stringify(command)],
			{ stdout: "pipe", stderr: "inherit" },
		);
		expect(await new Response(child.stdout).text()).toBe("");
		await child.exited;
		expect(child.signalCode).toBe("SIGKILL");
		const handle = open(path, options);
		const stored = rows(handle);
		const outcome = run(handle, command);
		if (outcome.status !== "saved") throw new Error(outcome.value.message);
		expect(stored.assertions).toContainEqual(expect.objectContaining({ id: outcome.value.id }));
		expect(rows(handle)).toEqual(stored);
		handle.close();
	});

	test.each(writes)("%s is refused under an old owner epoch", (_name, write) => {
		const path = workspace();
		const old = open(path, options);
		const current = open(path, options);
		const stored = rows(current);
		expect(() => run(old, write(header("late"), "first"))).toThrow(expect.objectContaining({ code: "STALE_EPOCH" }));
		expect(rows(current)).toEqual(stored);
		old.close();
		current.close();
	});

	test.each(writes)("%s refuses a missing, mismatched or foreign agent", (_name, write) => {
		const handle = open(workspace(), options);
		const stored = rows(handle);
		const token: IsolationPrincipal = {
			kind: "legacy",
			credential: { kind: "token", id: "peer" },
			role: "operator",
			permissions: ["modify"],
			boundAgentId: "other",
			allowedProjects: null,
		};
		for (const [id, agentId, principal, code] of [
			["missing", "", undefined, "INVALID_REQUEST"],
			["mismatched", "other", undefined, "AUTHORITY_CHANGED"],
			["foreign", "writer", token, "agent_binding_conflict"],
		] as const)
			expect(() => run(handle, write(header(id, agentId, now, principal), "first"))).toThrow(
				expect.objectContaining({ code }),
			);
		expect(rows(handle)).toEqual(stored);
		handle.close();
	});

	test("a receipt keeps no assertion text, and a replay after removal does not bring it back", () => {
		const handle = open(workspace(), options);
		const db = handle.connection();
		const command: AssertionCommand = {
			op: "ontology.createAssertion",
			payload: { ...header("purged"), input: { limits, assertion: { ...draft, content: "A private remark." } } },
		};
		expect(run(handle, command).status).toBe("saved");
		const held = db
			.prepare(
				"SELECT instr(CAST(result AS TEXT),'private remark') AS text FROM core_request_results WHERE request_id='purged'",
			)
			.get();
		expect(held).toEqual({ text: 0 });
		db.exec("DELETE FROM epistemic_assertions WHERE id!='stored'");
		expect(run(handle, command)).toEqual({
			status: "refused",
			value: { kind: "notFound", message: "assertion was not found" },
		});
		handle.close();
	});

	describe("a refused write", () => {
		const unseen = '[{"source_ref":"artifact:/vault/private.md"}]';
		const refusals: readonly (readonly [string, AssertionCommand, string])[] = [
			[
				"create",
				{
					op: "ontology.createAssertion",
					payload: { ...header("refused"), input: { limits, assertion: { ...draft, evidence: unseen } } },
				},
				`INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,content,captured_at,updated_at) VALUES('writer','/vault/private.md','x','note','s','s','open','${now}','${now}')`,
			],
			[
				"link",
				{
					op: "ontology.linkAssertion",
					payload: { ...header("refused"), input: { limits, id: "stored", attributeId: "late" } },
				},
				`INSERT INTO entity_attributes(id,aspect_id,agent_id,kind,content,normalized_content,status,claim_key,created_at,updated_at) VALUES('late','aspect','writer','attribute','late','late','active','late','${now}','${now}')`,
			],
			[
				"archive",
				{
					op: "ontology.archiveAssertion",
					payload: { ...header("refused"), input: { limits, id: "late", archivedBy: "test" } },
				},
				`INSERT INTO epistemic_assertions(id,agent_id,subject_entity_id,predicate,content,normalized_content,asserted_at,created_by,created_at,updated_at) VALUES('late','writer','subject','believes','late','late','${now}','test','${now}','${now}')`,
			],
			[
				"supersede",
				{
					op: "ontology.supersedeAssertion",
					payload: {
						...header("refused"),
						input: { limits, id: "stored", replacement: { ...draft, evidence: unseen } },
					},
				},
				`INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,content,captured_at,updated_at) VALUES('writer','/vault/private.md','x','note','s','s','open','${now}','${now}')`,
			],
		];
		const state = (handle: ReturnType<typeof open>) => ({
			...rows(handle),
			...Object.fromEntries(
				["core_request_results", "compartments", "compartment_members", "classification_access_version"].map(
					(table) => [table, handle.connection().prepare(`SELECT * FROM ${table} ORDER BY 1`).all()],
				),
			),
			changes: handle.connection().prepare("SELECT total_changes() AS count").get(),
		});

		test.each(refusals)("%s writes nothing, and its id is evaluated again", (_name, command, repair) => {
			const handle = open(workspace(), options);
			const before = state(handle);
			expect(run(handle, command).status).toBe("refused");
			expect(state(handle)).toEqual(before);
			handle.connection().exec(repair);
			expect(run(handle, command).status).toBe("saved");
			handle.close();
		});

		test.each(refusals.filter(([name]) => name === "create" || name === "supersede"))(
			"%s over a dangling citation leaves no combined label",
			(_name, command) => {
				const handle = open(workspace(), options);
				handle.connection().exec(
					`INSERT INTO classifications(id,name,created_at,updated_at) VALUES('cls_a','A','${now}','${now}'),('cls_b','B','${now}','${now}');
					INSERT INTO compartments(id,key,created_at) VALUES(91,'cls_a','${now}'),(92,'cls_b','${now}');
					INSERT INTO compartment_members VALUES(91,'cls_a'),(92,'cls_b');
					UPDATE entities SET compartment_id=91 WHERE id='subject';
					UPDATE epistemic_assertions SET compartment_id=91 WHERE id='stored';
					INSERT INTO memory_artifacts(agent_id,source_path,source_sha256,source_kind,session_id,session_token,content,captured_at,updated_at,compartment_id) VALUES('writer','/vault/private.md','x','note','s','s','open','${now}','${now}',92);
					INSERT INTO evidence_citations(derived_kind,derived_id,agent_id,evidence_kind,evidence_id) VALUES('entity','subject','writer','memory','gone')`,
				);
				const before = state(handle);
				expect(run(handle, command)).toEqual({
					status: "refused",
					value: { kind: "conflict", message: "evidence_citation_missing" },
				});
				expect(state(handle)).toEqual(before);
				handle.close();
			},
		);
	});

	describe("replay access", () => {
		const evidence = '[{"source_ref":"memory:seen","quote":"port is open"}]';
		const token: IsolationPrincipal = {
			kind: "legacy",
			credential: { kind: "token", id: "writer" },
			role: "operator",
			permissions: ["modify", "recall"],
			boundAgentId: "writer",
			allowedProjects: null,
		};
		const command: AssertionCommand = {
			op: "ontology.createAssertion",
			payload: { ...header("retry", "writer", now, token), input: { limits, assertion: { ...draft, evidence } } },
		};

		function restricted() {
			const handle = open(workspace(), options);
			const db = handle.connection();
			db.exec(
				`INSERT INTO classifications(id,name,created_at,updated_at) VALUES('cls_private','Private','${now}','${now}');
				INSERT INTO compartments(id,key,created_at) VALUES(9,'cls_private','${now}');
				INSERT INTO compartment_members VALUES(9,'cls_private');
				INSERT INTO memories(id,content,agent_id,memory_kind,created_at,updated_at) VALUES('seen','The port is open.','writer','episodic','${now}','${now}')`,
			);
			return { handle, db };
		}

		test("a writer whose row was labeled beyond its reach still gets its own answer", () => {
			const { handle, db } = restricted();
			db.exec(
				`INSERT INTO classification_assignments(classification_id,agent_id,target_kind,target_id,applied_at) VALUES('cls_private','writer','agent','*','${now}')`,
			);
			const first = run(handle, command);
			expect(first.status).toBe("saved");
			expect(
				db.prepare("SELECT compartment_id FROM epistemic_assertions WHERE created_by='test' AND id!='stored'").get(),
			).toEqual({ compartment_id: 9 });
			expect(run(handle, command)).toEqual(first);
			handle.close();
		});
	});

	test("an organization credential bound to the organization agent can write under its all-agents reach", () => {
		const handle = open(workspace(), options);
		handle.connection().exec(
			`UPDATE agents SET kind='organization' WHERE id='writer';
			UPDATE organization SET claimed_at='${now}',organization_agent_id='writer',agent_model='single' WHERE id=1;
			INSERT INTO users(id,username,display_name,role,status) VALUES('member','member','member','member','active');
			INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES('session','member','browser','h','2099-01-01T00:00:00.000Z');
			INSERT INTO memories(id,content,agent_id,memory_kind,created_at,updated_at) VALUES('seen','The port is open.','writer','episodic','${now}','${now}')`,
		);
		const member: IsolationPrincipal = {
			kind: "user",
			userId: "member",
			credential: { kind: "session", id: "session" },
			role: "member",
			permissions: ["modify", "recall"],
			compliance: false,
			sessionId: "session",
			sourceKeyId: null,
			boundAgentId: "writer",
			allowedProjects: null,
		};
		const outcome = run(handle, {
			op: "ontology.createAssertion",
			payload: {
				...header("bound", "writer", now, member),
				input: {
					limits: { requestedReach: { kind: "all" }, projects: null },
					assertion: { ...draft, evidence: '[{"source_ref":"memory:seen","quote":"port is open"}]' },
				},
			},
		});
		expect(outcome).toMatchObject({ status: "saved", value: { agentId: "writer" } });
		handle.close();
	});
});
