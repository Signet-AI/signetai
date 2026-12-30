import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	domainCall,
	isolationCall,
	open,
	type ClassificationImportRequest,
	type ClassificationReadRequest,
	type ClassificationMutateRequest,
	type ClassificationReadResponse,
	type ClassificationTarget,
	type CoreHandle,
	type IsolationPrincipal,
	type ReaderInput,
} from "@signet/core-binding";
import {
	appendTranscriptTurn,
	beginTurnStage,
	cleanTurnRows,
	deleteTurnRows,
	publishTurnStage,
	readTranscriptPage,
	readTurnHead,
	readTurnParts,
	stageTurnBatch,
	StaleTranscriptWrite,
} from "../../transcripts/store/turn-rows";

const now = "2026-12-19T12:00:00.000Z";
const later = "2027-06-01T00:00:00.000Z";
const root = mkdtempSync(join(tmpdir(), "classification-native-"));
const handles: CoreHandle[] = [];
let sequence = 0;
let request = 0;
afterEach(() => {
	for (const handle of handles.splice(0).reverse()) handle.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Db = ReturnType<CoreHandle["connection"]>;
type UserPrincipal = Extract<IsolationPrincipal, { readonly kind: "user" }>;
type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Mutation = Without<ClassificationMutateRequest, "requestId" | "now">;
type Import = Without<ClassificationImportRequest, "requestId" | "now">;
type ReadBody = ClassificationReadRequest["read"];

const local: IsolationPrincipal = { kind: "local" };

function user(userId: string, session: string, extra: Partial<UserPrincipal> = {}): UserPrincipal {
	return {
		kind: "user",
		userId,
		credential: { kind: "session", id: session },
		role: "member",
		permissions: ["remember", "recall", "modify", "forget", "recover", "documents"],
		compliance: false,
		sessionId: session,
		sourceKeyId: null,
		boundAgentId: null,
		allowedProjects: null,
		...extra,
	};
}

const alice = user("alice", "s-alice");
const bob = user("bob", "s-bob");
const carol = user("carol", "s-carol", {
	role: "admin",
	compliance: true,
	permissions: ["remember", "recall", "modify", "forget", "recover", "admin", "classify", "audit"],
});

function workspace(): { readonly handle: CoreHandle; readonly db: Db } {
	const handle = open(join(root, `case-${sequence++}.db`), {
		networkFilesystem: false,
		now,
		requireWorkspaceLock: true,
	});
	handles.push(handle);
	const db = handle.connection();
	const exec = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
	db.exec("DROP TABLE IF EXISTS vec_embeddings; DROP TABLE IF EXISTS vec_embeddings_staging");
	exec(
		"UPDATE organization SET claimed_at=?,organization_agent_id='org-agent',legacy_key_deadline=NULL WHERE id=1",
		now,
	);
	for (const [id, role, compliance] of [
		["alice", "member", 0],
		["bob", "member", 0],
		["carol", "admin", 1],
	] as const)
		exec(
			"INSERT INTO users(id,username,display_name,role,compliance,status) VALUES(?,?,?,?,?,'active')",
			id,
			id,
			id,
			role,
			compliance,
		);
	exec("INSERT INTO groups(id,name) VALUES('hr','HR')");
	exec("INSERT INTO group_members(group_id,user_id,role) VALUES('hr','alice','member')");
	for (const [id, owner] of [
		["agent-a", "alice"],
		["agent-b", "bob"],
	] as const)
		exec(
			"INSERT OR REPLACE INTO agents(id,name,read_policy,created_at,updated_at,kind,owner_user_id) VALUES(?,?,'isolated',?,?,'personal',?)",
			id,
			id,
			now,
			now,
			owner,
		);
	exec(
		"INSERT OR REPLACE INTO agents(id,name,read_policy,created_at,updated_at,kind) VALUES('org-agent','org','isolated',?,?,'organization')",
		now,
		now,
	);
	for (const [id, owner] of [
		["s-alice", "alice"],
		["s-bob", "bob"],
		["s-carol", "carol"],
	] as const)
		exec(
			"INSERT INTO auth_sessions(id,user_id,kind,token_hash,access_expires_at) VALUES(?,?,'browser','h',?)",
			id,
			owner,
			later,
		);
	for (const [id, agent, author] of [
		["m-a", "agent-a", "alice"],
		["m-a2", "agent-a", "alice"],
		["m-b", "agent-b", "bob"],
	] as const)
		exec(
			"INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at,author_user_id) VALUES(?,?,?,'global','fact',?,?,?)",
			id,
			`content ${id}`,
			agent,
			now,
			now,
			author,
		);
	return { handle, db };
}

function mutate(handle: CoreHandle, payload: Mutation, requestId = `r-${request++}`) {
	return isolationCall(handle, "classification.mutate", { ...payload, requestId, now });
}

function imported(handle: CoreHandle, payload: Import) {
	return isolationCall(handle, "classification.import", { ...payload, requestId: `r-${request++}`, now });
}

function read(handle: CoreHandle, principal: IsolationPrincipal, body: ReadBody): ClassificationReadResponse {
	const reader: ReaderInput = {
		principal,
		requestedReach: { kind: "all" },
		projects: null,
		now: new Date().toISOString(),
	};
	return isolationCall(handle, "classification.read", { reader, read: body });
}

function code(run: () => unknown): string | undefined {
	try {
		run();
	} catch (error) {
		return typeof error === "object" && error !== null ? String(Reflect.get(error, "code")) : String(error);
	}
	return undefined;
}

function message(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return "";
}

function create(handle: CoreHandle, name = "HR"): string {
	const created = mutate(handle, {
		op: "create",
		principal: carol,
		name,
		color: null,
		description: null,
		audience: [{ kind: "group", id: "hr" }],
		appliers: [],
	});
	if (created.op !== "create") throw new Error("unexpected response");
	return created.result.id;
}

function enqueue(
	handle: CoreHandle,
	principal: IsolationPrincipal,
	id: string,
	target: ClassificationTarget,
	remove = false,
): string {
	const queued = mutate(handle, { op: "enqueue", principal, id, target, remove });
	if (queued.op !== "enqueue") throw new Error("unexpected response");
	return queued.result.jobId;
}

function drive(handle: CoreHandle, jobId: string, agentId: string, maxTurns = 50): string {
	const principal: IsolationPrincipal = { kind: "systemJob", jobId, agentId };
	for (let turn = 0; turn < maxTurns; turn++) {
		const result = mutate(handle, { op: "execute", principal, jobId });
		if (result.op !== "execute") throw new Error("unexpected response");
		if (result.result.status !== "running" && result.result.status !== "pending") return result.result.status;
	}
	throw new Error(
		`classification did not settle: ${JSON.stringify(mutate(handle, { op: "execute", principal, jobId }))}`,
	);
}

function labels(db: Db, table: string, id: string): readonly string[] {
	return db
		.prepare(
			`SELECT cm.classification_id AS label FROM ${table} r JOIN compartment_members cm ON cm.compartment_id=r.compartment_id WHERE r.id=? ORDER BY 1`,
		)
		.all(id)
		.map((row) => String(row.label));
}

function count(db: Db, sql: string, ...args: string[]): number {
	return Number(db.prepare(sql).get(...args)?.n);
}

const memory = (id: string, agentId: string): ClassificationTarget => ({ kind: "memory", id, agentId });

describe("classification transitions", () => {
	test("relabeling retires the capture lease without losing the admitted turn", () => {
		const { handle, db } = workspace();
		const scope = { agentId: "agent-a", project: null, compartmentId: null, sessionKey: "capture" };
		const request = { now, deadlineMs: 1_000 };
		const admitted = domainCall(handle, "capture.recordLivePrompt", {
			...request,
			requestId: "capture-prompt",
			actor: { kind: "principal", principal: alice },
			target: { kind: "agent", scope },
			input: {
				input: {
					author: { userId: "alice", credential: "browser" },
					basePath: root,
					harness: "codex",
					userMessage: "admitted turn",
				},
			},
		});
		const lease = (token: string) =>
			domainCall(handle, "capture.lease", {
				...request,
				requestId: token,
				actor: { kind: "scheduler" },
				target: { kind: "workspace" },
				input: { lease: { token, expiresAt: "2026-12-19T12:01:00.000Z" } },
			});
		const old = lease("capture-before-label");
		if (!admitted || !old) throw new Error("Expected a durable prompt and lease");
		const classification = create(handle);
		const jobId = enqueue(handle, carol, classification, { kind: "agent", id: "agent-a", agentId: "agent-a" });
		expect(drive(handle, jobId, "agent-a")).toBe("complete");
		expect(labels(db, "transcript_capture_jobs", admitted.id)).toEqual([classification]);
		expect(
			code(() =>
				domainCall(handle, "capture.release", {
					...request,
					requestId: "capture-stale-release",
					actor: {
						kind: "continuation",
						continuation: { kind: "capture", lease: old.lease, lifecycleToken: old.lifecycleToken, source: old.source },
					},
					target: { kind: "agent", scope: old.scope },
					input: {},
				}),
			),
		).toBe("AUTHORITY_CHANGED");
		const replacement = lease("capture-after-label");
		expect(replacement?.lease.jobId).toBe(admitted.id);
		expect(replacement?.lease.generation).toBe(old.lease.generation + 1);
		expect(replacement?.scope.compartmentId).toBeNumber();
		expect(db.prepare("SELECT transcript,attempts FROM transcript_capture_jobs WHERE id=?").get(admitted.id)).toEqual({
			transcript: "User: admitted turn",
			attempts: 1,
		});
	});

	test("classifying a head during cancellation never relabels or loses its turn parts", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		db.exec(`
			INSERT INTO session_transcripts(agent_id,session_key,content,created_at,turn_storage)
			VALUES ('agent-a','shared','','now',1),('agent-b','shared','','now',1);
			INSERT INTO session_transcript_turns(id,agent_id,session_key,position,part,revision,content)
			VALUES (1,'agent-b','shared',x'80',0,0,'other');
		`);
		const target = { kind: "session", id: "shared", agentId: "agent-a" } as const;
		const scope = { agentId: target.agentId, sessionKey: target.id, compartmentId: null };
		for (let i = 0; i < 600; i++) appendTranscriptTurn(db, scope, i, { role: "user", content: `t${i}` }, now);
		const stage = beginTurnStage(db, scope, 600);
		while (cleanTurnRows(db, scope, stage)) {}
		let last = readTurnParts(db, scope, 600, null);
		for (;;) {
			const next = readTurnParts(db, scope, 600, last.at(-1) ?? null);
			if (!next.length) break;
			last = next;
		}
		stageTurnBatch(
			db,
			scope,
			stage,
			{
				retire: last.slice(-3),
				insert: [
					{ position: Buffer.from([1]), part: 0, role: "user", digest: "11".repeat(32), content: "\nUser: staged" },
				],
			},
			0,
			now,
		);
		appendTranscriptTurn(db, scope, 600, { role: "user", content: "evidence" }, now);
		const jobId = enqueue(handle, carol, id, target);
		const principal: IsolationPrincipal = { kind: "systemJob", jobId, agentId: target.agentId };
		const firstStep = mutate(handle, { op: "execute", principal, jobId });
		if (firstStep.op !== "execute") throw new Error("Expected a classification step");
		const c = db
			.prepare("SELECT compartment_id FROM session_transcripts WHERE agent_id='agent-a'")
			.get()?.compartment_id;
		if (typeof c !== "number") throw new Error("Classification did not relabel the head");
		const classified = { ...scope, compartmentId: c };
		expect(readTurnHead(db, scope)).toBeUndefined();
		const revision = 602;
		const tail = () => readTranscriptPage(db, classified, revision, "backward", 512, null).bytes.toString();
		expect(tail()).toEndWith("User: t597\nUser: t598\nUser: t599\nUser: evidence");
		while (cleanTurnRows(db, classified))
			expect(tail()).toEndWith("User: t597\nUser: t598\nUser: t599\nUser: evidence");
		const starting = firstStep.result.status;
		expect(starting === "running" || starting === "pending" ? drive(handle, jobId, target.agentId) : starting).toBe(
			"complete",
		);
		expect(tail()).toEndWith("User: t597\nUser: t598\nUser: t599\nUser: evidence");
		expect(count(db, "SELECT COUNT(*) AS n FROM session_transcript_turns WHERE agent_id='agent-a'")).toBe(601);
		expect(() => publishTurnStage(db, classified, stage, { count: 0, bytes: 0, batches: [], change: "" }, now)).toThrow(
			StaleTranscriptWrite,
		);
		expect(drive(handle, enqueue(handle, carol, id, target, true), target.agentId)).toBe("complete");
		expect(readTurnHead(db, scope)?.turn_canceled).toBe(0);
		expect(() =>
			db.exec("DELETE FROM session_transcripts WHERE agent_id='agent-a' AND session_key='shared'"),
		).toThrow();
		while (deleteTurnRows(db, scope)) {}
		expect(db.prepare("SELECT id FROM session_transcript_turns ORDER BY id").all()).toEqual([{ id: 1 }]);
	});
	test("classify, unclassify, and purge between every turn transaction", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		for (const cancel of [false, true]) {
			for (const action of ["classify", "unclassify", "purge"] as const) {
				for (let cut = 0; cut < (cancel ? 8 : 6); cut++) {
					const target = { kind: "session", id: `step-${cancel}-${action}-${cut}`, agentId: "agent-a" } as const;
					const scope: { agentId: string; sessionKey: string; compartmentId: number | null } = {
						agentId: target.agentId,
						sessionKey: target.id,
						compartmentId: null,
					};
					const relabel = (remove: boolean) => {
						expect(drive(handle, enqueue(handle, carol, id, target, remove), scope.agentId)).toBe("complete");
						const c = db
							.prepare("SELECT compartment_id FROM session_transcripts WHERE agent_id=? AND session_key=?")
							.get(scope.agentId, scope.sessionKey)?.compartment_id;
						if (remove ? c !== null : typeof c !== "number") throw new Error("Unexpected compartment after relabel");
						scope.compartmentId = typeof c === "number" ? c : null;
					};
					db.prepare(
						"INSERT INTO session_transcripts(agent_id,session_key,content,created_at,turn_storage) VALUES(?,?,'','now',1)",
					).run(scope.agentId, scope.sessionKey);
					appendTranscriptTurn(db, scope, 0, { role: "user", content: "old" }, now);
					if (action === "unclassify") relabel(false);
					const retire = readTurnParts(db, scope, 1, null);
					const insert = [
						{
							position: Buffer.from([192]),
							part: 0,
							role: "user" as const,
							digest: "11".repeat(32),
							content: "\nUser: new",
						},
					];
					const batches = [
						{ retire, insert: [] },
						{ retire: [], insert },
					];
					const plan = { count: 1, bytes: 9, batches, change: "new" };
					let stage: ReturnType<typeof beginTurnStage> | undefined;
					const currentStage = () => {
						if (!stage) throw new Error("Stage is missing");
						return stage;
					};
					const steps = [
						() => {
							stage = beginTurnStage(db, scope, 1);
						},
						() => expect(cleanTurnRows(db, scope, currentStage())).toBe(false),
						() => stageTurnBatch(db, scope, currentStage(), { retire, insert: [] }, 0, now),
						() => stageTurnBatch(db, scope, currentStage(), { retire: [], insert }, 1, now),
						() =>
							cancel
								? appendTranscriptTurn(db, scope, 1, { role: "user", content: "live" }, now)
								: publishTurnStage(db, scope, currentStage(), plan, now),
						() => expect(cleanTurnRows(db, scope)).toBe(true),
						...(cancel
							? [() => expect(cleanTurnRows(db, scope)).toBe(true), () => expect(cleanTurnRows(db, scope)).toBe(false)]
							: []),
					];
					for (const [i, step] of steps.entries()) {
						if (i === cut) {
							if (action === "purge") {
								expect(deleteTurnRows(db, scope)).toBe(false);
								expect(() => readTranscriptPage(db, scope, i <= 4 ? 1 : cancel ? 3 : 2, "forward", 1024, null)).toThrow(
									StaleTranscriptWrite,
								);
								if (stage && i < 5) expect(step).toThrow(StaleTranscriptWrite);
								while (deleteTurnRows(db, scope)) {}
								expect(readTurnHead(db, scope)).toBeUndefined();
								break;
							}
							const previous = { ...scope };
							relabel(action === "unclassify");
							expect(readTurnHead(db, previous)).toBeUndefined();
						}
						step();
						const text = readTranscriptPage(
							db,
							scope,
							i < 4 ? 1 : cancel ? 3 : 2,
							"forward",
							1024,
							null,
						).bytes.toString();
						expect(text).toBe(i < 4 ? "User: old" : cancel ? "User: old\nUser: live" : "User: new");
					}
				}
			}
		}
	}, 60000);
	test("a costly classification fence yields before its row cap and resumes from committed progress", () => {
		const { handle, db } = workspace();
		const rowCount = 300;
		db.prepare(
			`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<?)
			 INSERT INTO memories(id,content,agent_id,visibility,type,created_at,updated_at,author_user_id)
			 SELECT 'fence-'||n,'fence content','agent-a','global','fact',?,?,'alice' FROM rows`,
		).run(rowCount, now, now);
		db.exec("CREATE VIRTUAL TABLE vec_embeddings USING vec0(id TEXT PRIMARY KEY,embedding FLOAT[3])");
		const repair = isolationCall(handle, "index.project", {
			requestId: `r-${request++}`,
			now,
			principal: local,
			mode: { kind: "repair", ftsBase: null },
			store: "embeddings",
			projection: "vec_embeddings",
		});
		expect(repair.phase).toBe("ready");
		const id = create(handle);
		const jobId = enqueue(handle, alice, id, memory("m-a", "agent-a"));
		const principal: IsolationPrincipal = { kind: "systemJob", jobId, agentId: "agent-a" };
		db.exec(`CREATE TEMP TRIGGER slow_fence_copy BEFORE INSERT ON fts_shard_members
			 WHEN EXISTS(SELECT 1 FROM fts_shard_repairs WHERE base=new.base AND job_id IS NOT NULL)
			 BEGIN SELECT length(hex(randomblob(1048576))); END`);
		const copied = () =>
			count(
				db,
				`SELECT count(*) n FROM fts_shard_members m JOIN fts_shard_repairs r
			 ON r.base=m.base AND r.building_generation=m.generation WHERE r.job_id=?`,
				jobId,
			);
		for (let turn = 0; turn < rowCount + 16 && copied() === 0; turn++) {
			const result = mutate(handle, { op: "execute", principal, jobId });
			expect(result.op === "execute" && result.result.phase).toBe("preparing-shards");
		}
		const partial = copied();
		expect(partial).toBeGreaterThan(0);
		expect(partial).toBeLessThan(100);
		expect(labels(db, "memories", "m-a")).toEqual([]);
		db.exec("DROP TRIGGER slow_fence_copy");
		mutate(handle, { op: "execute", principal, jobId });
		expect(copied()).toBeGreaterThan(partial);
		expect(drive(handle, jobId, "agent-a", 2 * rowCount + 32)).toBe("complete");
		expect(labels(db, "memories", "m-a")).toEqual([id]);
		expect(copied()).toBe(0);
	});

	test("an owner applies a label that only its audience can see, and the system job publishes it", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		const jobId = enqueue(handle, alice, id, memory("m-a", "agent-a"));
		expect(drive(handle, jobId, "agent-a")).toBe("complete");
		expect(labels(db, "memories", "m-a")).toEqual([id]);
		expect(labels(db, "memories", "m-a2")).toEqual([]);
		const list = read(handle, alice, { op: "list", includePrincipals: false });
		expect(list.op === "list" && list.result.map((row) => row.id)).toEqual([id]);
		const hidden = read(handle, bob, { op: "list", includePrincipals: false });
		expect(hidden.op === "list" && hidden.result).toEqual([]);
		expect(code(() => read(handle, bob, { op: "get", id, includePrincipals: false }))).toBe("not_found");
		expect(count(db, "SELECT count(*) n FROM audit_events WHERE action='classification.apply'")).toBe(1);
	});

	test("A: a principal cannot classify another agent's rows and leaves no job behind", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		expect(code(() => enqueue(handle, bob, id, memory("m-a", "agent-a")))).toBe("not_found");
		expect(code(() => enqueue(handle, alice, id, memory("m-b", "agent-b")))).toBe("not_found");
		expect(code(() => enqueue(handle, alice, id, memory("m-z", "agent-missing")))).toBe("not_found");
		const bound = user("alice", "s-alice", { boundAgentId: "agent-a" });
		expect(code(() => enqueue(handle, bound, id, memory("m-b", "agent-b")))).toBe("not_found");
		expect(count(db, "SELECT count(*) n FROM org_jobs WHERE kind LIKE 'classify%'")).toBe(0);
	});

	test("a compliance officer may classify and rebuild another user's personal agent", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		const jobId = enqueue(handle, carol, id, memory("m-a", "agent-a"));
		expect(drive(handle, jobId, "agent-a")).toBe("complete");
		expect(labels(db, "memories", "m-a")).toEqual([id]);
		const rebuilt = mutate(handle, { op: "rebuild", principal: carol, agentId: "agent-b", cursor: null });
		expect(rebuilt.op).toBe("rebuild");
		expect(code(() => enqueue(handle, bob, id, memory("m-a", "agent-a")))).toBe("not_found");
	});

	test("C: hidden definitions and unreadable targets look the same to apply, preview and items", () => {
		const { handle } = workspace();
		const id = create(handle);
		expect(code(() => enqueue(handle, alice, "cls_missing", memory("m-a", "agent-a")))).toBe("not_found");
		expect(code(() => enqueue(handle, bob, id, memory("m-b", "agent-b")))).toBe("not_found");
		expect(code(() => read(handle, bob, { op: "preview", id, target: memory("m-b", "agent-b") }))).toBe("not_found");
		expect(code(() => read(handle, bob, { op: "items", id, cursor: null }))).toBe("not_found");
		const jobId = enqueue(handle, alice, id, memory("m-a", "agent-a"));
		drive(handle, jobId, "agent-a");
		const items = read(handle, alice, { op: "items", id, cursor: null });
		expect(items.op === "items" && items.result.items.map((item) => item.memory?.content)).toEqual(["content m-a"]);
		expect(code(() => read(handle, alice, { op: "items", id, cursor: "not-json" }))).toBe("invalid_cursor");
	});

	test("V: a replayed enqueue is reauthorized before its stored receipt", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		const body = { id, target: memory("m-a", "agent-a"), remove: false } as const;
		const first = mutate(handle, { op: "enqueue", principal: alice, ...body }, "replay-1");
		expect(mutate(handle, { op: "enqueue", principal: alice, ...body }, "replay-1")).toEqual(first);
		expect(count(db, "SELECT count(*) n FROM org_jobs")).toBe(1);
		expect(code(() => mutate(handle, { op: "enqueue", principal: bob, ...body }, "replay-1"))).not.toBe(undefined);
		db.prepare("UPDATE auth_sessions SET revoked_at=? WHERE id='s-alice'").run(now);
		expect(code(() => mutate(handle, { op: "enqueue", principal: alice, ...body }, "replay-1"))).toBe("unauthorized");
		expect(count(db, "SELECT count(*) n FROM org_jobs")).toBe(1);
	});

	test("V: removing the applier group denies a replayed apply instead of returning the receipt", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		mutate(handle, { op: "appliers", principal: carol, id, principals: [{ kind: "group", id: "hr" }] });
		const body = { id, target: memory("m-a", "agent-a"), remove: false } as const;
		mutate(handle, { op: "enqueue", principal: alice, ...body }, "replay-g");
		db.prepare("DELETE FROM group_members WHERE group_id='hr' AND user_id='alice'").run();
		expect(code(() => mutate(handle, { op: "enqueue", principal: alice, ...body }, "replay-g"))).toBe("not_found");
	});

	test("P: system continuation must name the job it continues and a user cannot execute", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		const jobId = enqueue(handle, alice, id, memory("m-a", "agent-a"));
		expect(
			code(() =>
				mutate(handle, {
					op: "execute",
					principal: { kind: "systemJob", jobId: "job_forged", agentId: "agent-a" },
					jobId,
				}),
			),
		).toBe("unauthorized");
		expect(
			code(() => mutate(handle, { op: "execute", principal: { kind: "systemJob", jobId, agentId: "agent-b" }, jobId })),
		).toBe("agent_binding_conflict");
		expect(code(() => mutate(handle, { op: "execute", principal: alice, jobId }))).toBe("permission");
		expect(code(() => mutate(handle, { op: "record-error", principal: alice, jobId, error: "x" }))).toBe("permission");
		expect(
			code(() =>
				mutate(handle, {
					op: "create",
					principal: alice,
					name: "X",
					color: null,
					description: null,
					audience: [],
					appliers: [],
				}),
			),
		).toBe("permission");
		expect(count(db, "SELECT count(*) n FROM classification_assignments")).toBe(0);
	});

	test("a job waiting behind another job on its agent never fails for waiting", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		const ahead = enqueue(handle, carol, id, memory("m-a", "agent-a"));
		const waiting = enqueue(handle, carol, id, memory("m-a2", "agent-a"));
		db.prepare("UPDATE org_jobs SET status='running' WHERE id=?").run(ahead);
		const principal: IsolationPrincipal = { kind: "systemJob", jobId: waiting, agentId: "agent-a" };
		for (let timeout = 0; timeout < 6; timeout++) {
			const execute = mutate(handle, { op: "execute", principal, jobId: waiting });
			expect(execute.op === "execute" && execute.result.status).toBe("pending");
			const recorded = mutate(handle, {
				op: "record-error",
				principal,
				jobId: waiting,
				error: "classification_pending_timeout",
			});
			expect(recorded.op === "record-error" && recorded.result).toEqual({
				status: "pending",
				failures: 0,
				followUp: null,
			});
		}
		db.prepare("UPDATE org_jobs SET status='complete' WHERE id=?").run(ahead);
		expect(drive(handle, waiting, "agent-a")).toBe("complete");
		expect(labels(db, "memories", "m-a2")).toEqual([id]);
	});

	test("background: a narrowing job finishes after its author leaves, a widening job fails and keeps the label", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		const narrowing = enqueue(handle, alice, id, memory("m-a", "agent-a"));
		db.prepare("UPDATE users SET status='deactivated' WHERE id='alice'").run();
		expect(drive(handle, narrowing, "agent-a")).toBe("complete");
		expect(labels(db, "memories", "m-a")).toEqual([id]);
		const widening = enqueue(handle, carol, id, memory("m-a", "agent-a"), true);
		db.prepare("UPDATE users SET compliance=0 WHERE id='carol'").run();
		expect(message(() => drive(handle, widening, "agent-a"))).toBe("not_found");
		const recorded = mutate(handle, {
			op: "record-error",
			principal: { kind: "systemJob", jobId: widening, agentId: "agent-a" },
			jobId: widening,
			error: "permission",
		});
		expect(recorded.op === "record-error" && recorded.result.status).toBe("failed");
		expect(db.prepare("SELECT status FROM org_jobs WHERE id=?").get(widening)).toEqual({ status: "failed" });
		expect(labels(db, "memories", "m-a")).toEqual([id]);
		expect(count(db, "SELECT count(*) n FROM classification_assignments")).toBe(1);
	});

	test("I: a pending label is in flight for readers outside its audience until it is cancelled", () => {
		const { handle } = workspace();
		const id = create(handle);
		const jobId = enqueue(handle, alice, id, memory("m-a", "agent-a"));
		const visibility = read(handle, bob, { op: "visibility" });
		expect(visibility.op === "visibility" && visibility.result.inFlightUserId).toBe("bob");
		const cancelled = mutate(handle, { op: "cancel", principal: carol, jobId });
		expect(cancelled.op === "cancel" && cancelled.result.status).toBe("running");
		expect(drive(handle, jobId, "agent-a")).toBe("cancelled");
		const after = read(handle, bob, { op: "visibility" });
		expect(after.op === "visibility" && after.result.inFlightUserId).toBe(undefined);
	});

	test("cancel requires compliance and never runs for a principal bound to another agent", () => {
		const { handle } = workspace();
		const id = create(handle);
		const jobId = enqueue(handle, alice, id, memory("m-a", "agent-a"));
		expect(code(() => mutate(handle, { op: "cancel", principal: alice, jobId }))).toBe("permission");
		const bound = { ...carol, boundAgentId: "agent-b" };
		expect(code(() => mutate(handle, { op: "cancel", principal: bound, jobId }))).toBe("not_found");
	});

	test("O: audience changes take effect on the next read", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		const jobId = enqueue(handle, alice, id, memory("m-a", "agent-a"));
		drive(handle, jobId, "agent-a");
		const compartment = Number(db.prepare("SELECT compartment_id n FROM memories WHERE id='m-a'").get()?.n);
		const before = read(handle, alice, { op: "readable" });
		expect(before.op === "readable" && before.result).toContain(compartment);
		mutate(handle, { op: "audience", principal: carol, id, principals: [{ kind: "user", id: "bob" }] });
		const narrowed = read(handle, alice, { op: "readable" });
		expect(narrowed.op === "readable" && narrowed.result).not.toContain(compartment);
		const widened = read(handle, bob, { op: "readable" });
		expect(widened.op === "readable" && widened.result).toContain(compartment);
	});

	test("E: legacy and empty principals never read visibility or import into a classified agent", () => {
		const { handle, db } = workspace();
		db.prepare(
			"INSERT INTO api_keys(id,prefix,name,key_hash,created_at,legacy,agent_id) VALUES('k1','k1','k1','h',?,1,'agent-a')",
		).run(now);
		const legacy: IsolationPrincipal = {
			kind: "legacy",
			credential: { kind: "api_key", id: "k1" },
			role: "member",
			permissions: ["remember"],
			boundAgentId: "agent-a",
			allowedProjects: null,
		};
		expect(code(() => read(handle, legacy, { op: "visibility" }))).toBe("unauthorized");
		const id = create(handle);
		enqueue(handle, carol, id, { kind: "agent", id: "agent-a", agentId: "agent-a" });
		expect(
			code(() =>
				imported(handle, {
					op: "import-create",
					principal: legacy,
					jobId: "imp-job",
					agentId: "agent-a",
					schemaId: null,
					duplicateMode: "skip",
					files: [],
					classificationId: null,
				}),
			),
		).toBe("classified_destination");
		expect(count(db, "SELECT count(*) n FROM source_import_jobs")).toBe(0);
	});

	test("U: imports and rebuilds name an agent", () => {
		const { handle } = workspace();
		expect(
			code(() =>
				imported(handle, {
					op: "import-create",
					principal: local,
					jobId: "imp-job",
					agentId: "",
					schemaId: null,
					duplicateMode: "skip",
					files: [],
					classificationId: null,
				}),
			),
		).toBe("agent_required");
	});

	test("import: a bound generation cannot be rebound by another author", () => {
		const { handle, db } = workspace();
		const created = imported(handle, {
			op: "import-create",
			principal: alice,
			jobId: "imp-a",
			agentId: "org-agent",
			schemaId: null,
			duplicateMode: "skip",
			files: [{ id: "f1", name: "a.md" }],
			classificationId: null,
		});
		expect(created.op === "import-create" && created.result.jobId).toBe("imp-a");
		db.prepare("UPDATE source_import_files SET storage_state='sealed',upload_generation=1 WHERE id='f1'").run();
		const bind = {
			agentId: "org-agent",
			jobId: "imp-a",
			fileId: "f1",
			generation: 1,
			sourceId: "src-1",
			duplicateSourceId: null,
		};
		expect(code(() => imported(handle, { op: "import-bind", principal: bob, ...bind }))).toBe("not_owner");
		const bound = imported(handle, { op: "import-bind", principal: alice, ...bind });
		expect(bound.op === "import-bind" && bound.result).toEqual({ sourceId: "src-1", bound: true });
		expect(code(() => imported(handle, { op: "import-bind", principal: alice, ...bind, generation: 2 }))).toBe(
			"stale_import_binding",
		);
	});

	test("reconcileSupersede detaches a hidden superseder and restores it when the audience covers it again", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		db.prepare("UPDATE memories SET superseded_by='m-a2' WHERE id='m-a'").run();
		const jobId = enqueue(handle, alice, id, memory("m-a2", "agent-a"));
		drive(handle, jobId, "agent-a");
		expect(db.prepare("SELECT superseded_by FROM memories WHERE id='m-a'").get()).toEqual({ superseded_by: null });
		expect(
			code(() =>
				isolationCall(handle, "classification.reconcileSupersede", {
					requestId: `r-${request++}`,
					now,
					principal: bob,
					memoryId: "m-a",
					cause: "test",
				}),
			),
		).toBe("agent_not_permitted");
		const unclassify = enqueue(handle, carol, id, memory("m-a2", "agent-a"), true);
		drive(handle, unclassify, "agent-a");
		const result = isolationCall(handle, "classification.reconcileSupersede", {
			requestId: `r-${request++}`,
			now,
			principal: local,
			memoryId: "m-a",
			cause: "test",
		});
		expect(result.supersederId).toBe("m-a2");
	});

	test("reverse: rebuild needs compliance and never recreates purged rows", () => {
		const { handle, db } = workspace();
		const id = create(handle);
		drive(handle, enqueue(handle, alice, id, memory("m-a", "agent-a")), "agent-a");
		expect(code(() => mutate(handle, { op: "rebuild", principal: alice, agentId: "agent-a", cursor: null }))).toBe(
			"permission",
		);
		db.prepare("DELETE FROM memories WHERE id='m-a'").run();
		let cursor: { readonly table: number; readonly rowid: number; readonly updated: number } | null = null;
		for (let page = 0; page < 100; page++) {
			const rebuilt = mutate(handle, { op: "rebuild", principal: carol, agentId: "agent-a", cursor });
			if (rebuilt.op !== "rebuild") throw new Error("unexpected response");
			cursor = rebuilt.result.cursor ?? null;
			if (cursor === null) break;
		}
		expect(count(db, "SELECT count(*) n FROM memories WHERE id='m-a'")).toBe(0);
		const recovered = mutate(handle, { op: "recover", principal: carol, cursor: null });
		expect(recovered.op === "recover" && recovered.result.jobs).toEqual([
			{ jobId: "job_supersede_audience_repair", agentId: null },
		]);
	});
});
