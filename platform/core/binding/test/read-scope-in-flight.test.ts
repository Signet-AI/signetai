import { openConnection, type Connection as Database } from "@signet/core-binding";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { runMigrations } from "./migrations/fixture.ts";
import { inFlightClassificationJobsSql, inFlightClassificationLabelsSql } from "../../src/read-scope";

let db: Database;
beforeAll(() => {
	db = openConnection(":memory:", {
		networkFilesystem: false,
		repair: true,
		lock: "external",
		now: new Date().toISOString(),
	});
	runMigrations(db);
});
afterAll(() => db.close());

interface Job {
	readonly id: string;
	readonly kind: string;
	readonly status: string;
	readonly params: string;
}
interface Row {
	readonly id: string;
	readonly agent: string;
	readonly source: string | null;
}
const text = (value: unknown): string | undefined =>
	typeof value === "string" ? value : typeof value === "number" ? String(value) : undefined;
function parsed(job: Job): { cls?: string; kind?: string; agent?: string; target?: string } {
	let value: unknown;
	try {
		value = JSON.parse(job.params);
	} catch {
		return {};
	}
	if (typeof value !== "object" || value === null) return {};
	const params = Object.fromEntries(Object.entries(value));
	const target =
		typeof params.target === "object" && params.target !== null
			? Object.fromEntries(Object.entries(params.target))
			: {};
	return { cls: text(params.id), kind: text(target.kind), agent: text(target.agentId), target: text(target.id) };
}
function expected(
	row: Row,
	jobs: readonly Job[],
	assigned: ReadonlySet<string>,
	mode: "jobs" | "labels",
	preparing: string | null,
): string[] {
	const matches = jobs.filter((job) => {
		const p = parsed(job);
		const active =
			job.kind === "classify" &&
			(job.status === "pending" ||
				job.status === "running" ||
				(job.status === "failed" && (mode === "jobs" || assigned.has(`${p.agent}|${p.kind}|${p.target}|${p.cls}`))));
		if (!active && !(job.id === preparing && job.kind === "classify-preparing")) return false;
		if (p.agent !== row.agent || p.target === undefined) return p.agent === row.agent && p.kind === "agent";
		const session = row.source;
		return (
			p.kind === "agent" ||
			(p.kind === "memory" && p.target === row.id) ||
			(p.kind === "session" &&
				session !== null &&
				(p.target === session || `session:${p.target}` === session || p.target === `session:${session}`)) ||
			(p.kind === "source" && session !== null && (p.target === session || session.startsWith(`${p.target}:`)))
		);
	});
	if (mode === "jobs") return matches.map((job) => job.id).sort();
	return [...new Set(matches.flatMap((job) => parsed(job).cls ?? []))].sort();
}

test("in-flight classification lookups are indexed and match the job predicate", () => {
	let seed = 9001;
	const random = (n: number) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return (seed >>> 8) % n;
	};
	const pick = <T>(values: readonly T[]): T => {
		const value = values[random(values.length)];
		if (value === undefined) throw new Error("empty choice");
		return value;
	};
	const agents = ["alice", "bob", "7"];
	const sources = [null, "vault", "vault:doc", "vault:doc:part", "session:run", "run", "session:", "other"];
	const rows: Row[] = Array.from({ length: 40 }, (_, i) => ({
		id: `m${i}`,
		agent: pick(agents),
		source: pick(sources),
	}));
	const candidates: Job[] = Array.from({ length: 400 }, (_, i) => {
		const target = {
			kind: pick(["agent", "memory", "session", "source", "unknown"]),
			id: pick<string | number | null>(["m1", "m2", "vault", "vault:doc", "run", "session:run", "", 7, null]),
			agentId: pick<string | number>(["alice", "bob", 7, "carol"]),
		};
		return {
			id: `job-${String(i).padStart(3, "0")}`,
			kind: pick(["classify", "classify", "classify-preparing", "export"]),
			status: pick(["pending", "running", "failed", "complete"]),
			params: random(25) === 0 ? "{not json" : JSON.stringify({ id: `cls-${random(5)}`, target }),
		};
	});
	const assigned = new Set<string>();
	const insertMemory = db.prepare(
		"INSERT INTO memories(id,content,agent_id,source_id,type,created_at,updated_at) VALUES(?,'body',?,?,'fact','2020','2020')",
	);
	const insertJob = db.prepare(
		"INSERT OR IGNORE INTO org_jobs(id,kind,status,params_json,created_at) VALUES(?,?,?,?,'2020')",
	);
	const insertAssignment = db.prepare(
		"INSERT OR IGNORE INTO classification_assignments(target_kind,target_id,agent_id,classification_id,applied_by,applied_at) VALUES(?,?,?,?,'test','2020')",
	);
	db.exec("BEGIN");
	for (const agent of agents)
		db.prepare("INSERT OR IGNORE INTO agents(id,name,created_at,updated_at) VALUES(?,?,'2020','2020')").run(
			agent,
			agent,
		);
	for (const row of rows) insertMemory.run(row.id, row.agent, row.source);
	const jobs: Job[] = [];
	for (const job of candidates) {
		if (insertJob.run(job.id, job.kind, job.status, job.params).changes === 0) continue;
		jobs.push(job);
		const p = parsed(job);
		if (job.status === "failed" && random(2) === 0 && p.kind !== "unknown" && p.kind && p.target && p.agent && p.cls) {
			db.prepare("INSERT OR IGNORE INTO classifications(id,name) VALUES(?,?)").run(p.cls, p.cls);
			insertAssignment.run(p.kind, p.target, p.agent, p.cls);
			assigned.add(`${p.agent}|${p.kind}|${p.target}|${p.cls}`);
		}
	}
	db.exec("COMMIT");
	const preparing =
		jobs.find(
			(job) =>
				job.kind === "classify-preparing" &&
				rows.some(
					(row) =>
						expected(row, jobs, assigned, "jobs", job.id).length > expected(row, jobs, assigned, "jobs", null).length,
				),
		)?.id ?? null;
	const cols = { memory: "id", session: "source_id", source: "source_id" };
	const statements = {
		implicit: `SELECT r.id,${inFlightClassificationJobsSql("r", { memory: undefined, session: undefined, source: undefined })} value FROM memories r WHERE r.id=?`,
		agentOnly: `SELECT r.id,${inFlightClassificationJobsSql("r", { memory: null, session: null, source: null })} value FROM memories r WHERE r.id=?`,
		jobs: `SELECT r.id,${inFlightClassificationJobsSql("r", cols)} value FROM memories r WHERE r.id=?`,
		labels: `SELECT r.id,${inFlightClassificationLabelsSql("r", cols)} value FROM memories r WHERE r.id=?`,
		preparing: `SELECT r.id,${inFlightClassificationJobsSql("r", cols, "_preparing.id")} value FROM memories r JOIN (SELECT ? id) _preparing WHERE r.id=?`,
	};
	for (const [name, sql] of Object.entries(statements)) {
		const plan = db
			.query<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${sql}`)
			.all(...(name === "preparing" ? ["x", "x"] : ["x"]))
			.map((row) => row.detail);
		expect(plan.filter((detail) => /^SCAN _?_signet_classification_job(?:_target)?(?: |$)/.test(detail))).toEqual([]);
		expect(
			plan.filter((detail) =>
				/_signet_classification_job_target USING INDEX idx_org_jobs_classification_target \(kind=\? AND <expr>=\? AND <expr>=\?/.test(
					detail,
				),
			).length,
		).toBe(name === "agentOnly" ? 1 : 4);
	}
	const matched = { jobs: 0, labels: 0, preparing: 0 };
	for (const row of rows) {
		const value = (sql: string, ...args: string[]) =>
			JSON.parse(db.query<{ value: string }, string[]>(sql).get(...args)?.value ?? "null");
		const owned = expected(row, jobs, assigned, "jobs", null);
		const labels = expected(row, jobs, assigned, "labels", null);
		expect(value(statements.jobs, row.id)).toEqual(owned);
		expect(value(statements.implicit, row.id)).toEqual(owned);
		expect(value(statements.agentOnly, row.id)).toEqual(
			expected(
				row,
				jobs.filter((job) => parsed(job).kind === "agent"),
				assigned,
				"jobs",
				null,
			),
		);
		expect(value(statements.labels, row.id)).toEqual(labels);
		matched.jobs += owned.length;
		matched.labels += labels.length;
		if (preparing) {
			const prepared = expected(row, jobs, assigned, "jobs", preparing);
			expect(value(statements.preparing, preparing, row.id)).toEqual(prepared);
			matched.preparing += prepared.length - owned.length;
		}
	}
	expect(matched.jobs).toBeGreaterThan(100);
	expect(matched.labels).toBeGreaterThan(40);
	expect(matched.preparing).toBeGreaterThan(0);
});
