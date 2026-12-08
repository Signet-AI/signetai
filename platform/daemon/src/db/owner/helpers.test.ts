import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ClassifiedDestinationError, compartmentFor, withWritePrincipal } from "@signet/core";
import { classificationVisibilityInDb } from "../../memory/classifications/owner";
import { memoryWriteDedupeSql, tableExists } from "./helpers";
import { readScopeSql, type ReadScope } from "../../recall/scope/read-scope";
import { currentClassificationFixture } from "../../memory/classifications/test-support/classification-fixture.test";

test("tableExists returns false for a missing Bun SQLite table", () => {
	const db = new Database(":memory:");
	try {
		expect(tableExists(db, "missing_table")).toBeFalse();
	} finally {
		db.close();
	}
});

test("every row inside the remember dedupe boundary is readable under the writer's authority", () => {
	const db = currentClassificationFixture();
	try {
		const labels = ["cls_l1", "cls_l2", "cls_l3"] as const;
		db.exec(
			"INSERT INTO agents(id,name,created_at,updated_at) VALUES('a1','a1','now','now'),('a2','a2','now','now');INSERT INTO classifications(id,name) VALUES('cls_l1','L1'),('cls_l2','L2'),('cls_l3','L3');INSERT INTO classification_audience VALUES('cls_l3','group','g3')",
		);
		const users = Array.from({ length: 8 }, (_, mask) => `u${mask}`);
		for (const [mask, user] of users.entries())
			for (const [index, label] of labels.entries())
				if (mask & (1 << index)) {
					if (label === "cls_l3")
						db.query("INSERT INTO group_members(group_id,user_id,role) VALUES('g3',?,'member')").run(user);
					else db.query("INSERT INTO classification_audience VALUES(?,'user',?)").run(label, user);
				}
		const compartments = [
			null,
			compartmentFor(db, ["cls_l1"]),
			compartmentFor(db, ["cls_l1", "cls_l2"]),
			compartmentFor(db, ["cls_l3"]),
		];
		const sessions: Readonly<Record<string, readonly string[]>> = {
			none: [],
			one: ["cls_l1"],
			two: ["cls_l1", "cls_l2"],
			three: ["cls_l3"],
		};
		for (const [session, assigned] of Object.entries(sessions))
			for (const label of assigned)
				db.query(
					"INSERT INTO classification_assignments(target_kind,target_id,agent_id,classification_id,applied_by,applied_at) VALUES('session',?,'a1',?,'fixture','now')",
				).run(`s-${session}`, label);
		const insert = db.query(
			"INSERT INTO memories(id,content,agent_id,visibility,project,compartment_id,created_at,updated_at) VALUES(?,?,?,?,?,?,'now','now')",
		);
		const pending: (readonly [string, string])[] = [];
		for (const agent of ["a1", "a2"])
			for (const visibility of ["global", "private", "archived"])
				for (const project of [null, "x"])
					for (const compartment of compartments) {
						const id = `${agent}-${visibility}-${project ?? "none"}-${compartment ?? 0}`;
						insert.run(id, id, agent, visibility, project, compartment);
						if (compartment !== null) continue;
						insert.run(`${id}-pending`, id, agent, visibility, project, null);
						pending.push([`${id}-pending`, agent]);
					}
		for (const [id, agent] of pending)
			db.query(
				"INSERT INTO org_jobs(id,kind,status,params_json,created_at) VALUES(?,'classify','pending',?,'now')",
			).run(`job-${id}`, JSON.stringify({ id: "cls_l2", target: { kind: "memory", id, agentId: agent } }));
		let checked = 0;
		let inside = 0;
		for (const user of [...users, null])
			for (const session of Object.keys(sessions))
				for (const project of [null, "x"])
					for (const visibility of ["global", "private"])
						for (const projects of project === null ? [null] : [null, [project], [project, "y"]])
							for (const reach of [{ kind: "own", agentId: "a1" } as const, { kind: "all" } as const]) {
								const writeScope = { agentId: "a1", sessionKey: `s-${session}` };
								const author = { userId: user, credential: user ? `session:${user}` : "local:host" };
								let boundary: ReturnType<typeof memoryWriteDedupeSql>;
								try {
									boundary = withWritePrincipal({ userId: user }, () =>
										memoryWriteDedupeSql(db, { writeScope, author }),
									);
								} catch (error) {
									if (error instanceof ClassifiedDestinationError) continue;
									throw error;
								}
								const visible = classificationVisibilityInDb(db, {
									userId: user,
									groupIds: [],
									local: false,
									hostOperator: user === null,
								});
								const scope: ReadScope = { ...visible, reach, projects, organizationMode: true };
								const readable = readScopeSql("readable", scope);
								const outside = db
									.query(
										`SELECT id FROM memories WHERE COALESCE(project,'')=? AND COALESCE(visibility,'global')=? ${boundary.sql} AND NOT EXISTS(SELECT 1 FROM memories readable WHERE readable.id=memories.id${readable.sql})`,
									)
									.all(project ?? "", visibility, ...boundary.params, ...readable.args);
								expect({ user, session, project, visibility, projects, reach, outside }).toEqual({
									user,
									session,
									project,
									visibility,
									projects,
									reach,
									outside: [],
								});
								checked++;
								inside += db
									.query(
										`SELECT id FROM memories WHERE COALESCE(project,'')=? AND COALESCE(visibility,'global')=? ${boundary.sql}`,
									)
									.all(project ?? "", visibility, ...boundary.params).length;
							}
		expect(checked).toBeGreaterThan(200);
		expect(inside).toBeGreaterThan(checked);
	} finally {
		db.close();
	}
});
