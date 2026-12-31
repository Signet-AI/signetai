import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rename, rm, unlink as fsUnlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { startManualInboxWorker, type ManualInboxAdmission, type ManualInboxRow } from "./manual-inbox-worker";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});
async function root() {
	const r = await mkdtemp(join(tmpdir(), "signet-manual-inbox-"));
	roots.push(r);
	return r;
}
function admission(): ManualInboxAdmission & { rows: Map<string, ManualInboxRow>; calls: string[]; enabled: boolean } {
	const rows = new Map();
	const calls: string[] = [];
	return {
		rows,
		calls,
		enabled: false,
		async isEnabled() {
			return this.enabled;
		},
		async enable() {
			this.enabled = true;
		},
		async claim(input) {
			calls.push(`claim:${input.fileName}`);
			const prior = this.rows.get(input.key);
			if (prior?.status === "imported" || prior?.status === "duplicate") return prior;
			if (prior?.status === "processing" && prior.sourceId) {
				const terminal = { ...prior, status: "imported" as const };
				this.rows.set(input.key, terminal);
				return terminal;
			}
			const kept = join(dirname(dirname(input.originalPath)), `kept-${input.key}`);
			await writeFile(kept, input.bytes);
			const row = {
				key: input.key,
				fileName: input.fileName,
				originalPath: kept,
				bytes: input.bytes,
				status: "processing" as const,
			};
			this.rows.set(input.key, row);
			return row;
		},
		async record(row) {
			this.rows.set(row.key, row);
		},
		async reject() {},
		holdSource: () => () => {},
		async recordPublication(row) {
			const prior = this.rows.get(row.key);
			if (prior) this.rows.set(row.key, { ...prior, sourceId: row.sourceId });
		},
	};
}

describe("manual inbox worker", () => {
	test("does not ingest pre-existing files until explicitly enabled", async () => {
		const r = await root();
		await Bun.write(join(r, "files", "old.md"), "old");
		const a = admission();
		const w = startManualInboxWorker({ root: r, admission: a, pollMs: 10 });
		await w.nudge();
		await new Promise((x) => setTimeout(x, 30));
		await w.stop();
		expect(a.calls).toEqual([]);
		expect(await Bun.file(join(r, "files", "old.md")).exists()).toBe(true);
	});
	test("enables a fresh empty inbox and dispatches documents with durable claim before removal", async () => {
		const r = await root();
		const a = admission();
		const dispatched: string[] = [];
		const w = startManualInboxWorker({
			root: r,
			admission: a,
			pollMs: 10,
			settleMs: 0,
			dispatchDocument: async (row) => {
				dispatched.push(row.fileName);
				if (!row.bytes) throw new Error("expected retained bytes");
				expect(new TextDecoder().decode(row.bytes)).toBe("hello");
				return { outcome: "imported", sourceId: "import:note" };
			},
		});
		await new Promise((x) => setTimeout(x, 20));
		await Bun.write(join(r, "files", "note.md"), "hello");
		await w.nudge();
		await new Promise((x) => setTimeout(x, 50));
		await w.stop();
		expect(dispatched).toEqual(["note.md"]);
		expect(a.calls).toEqual(["claim:note.md"]);
		expect(await Bun.file(join(r, "files", "note.md")).exists()).toBe(false);
		expect([...a.rows.values()][0]).toMatchObject({ status: "imported", sourceId: "import:note" });
	});
	test("retries a failed lease recovery and admits nothing before it succeeded", async () => {
		const r = await root();
		await Bun.write(join(r, "files", "note.md"), "note");
		const a = admission();
		a.enabled = true;
		let recoveries = 0;
		const w = startManualInboxWorker({
			root: r,
			admission: Object.assign(a, {
				reconcile: async () => {
					recoveries++;
					if (recoveries < 3) throw new Error("writes are blocked");
					a.calls.push("recovered");
				},
			}),
			dispatchDocument: async () => ({ outcome: "imported", sourceId: "source" }),
			pollMs: 10,
			settleMs: 0,
		});
		for (let i = 0; i < 200 && w.status().imported === 0; i++) await Bun.sleep(10);
		await Bun.sleep(30);
		await w.stop();
		expect(recoveries).toBe(3);
		expect(a.calls).toEqual(["recovered", "claim:note.md"]);
		expect(w.status().imported).toBe(1);
	});

	test("keeps a claimed inbox file retryable when document dispatch fails", async () => {
		const r = await root();
		const a = admission();
		const w = startManualInboxWorker({
			root: r,
			admission: a,
			pollMs: 1000,
			settleMs: 0,
			dispatchDocument: async () => {
				throw new Error("index unavailable");
			},
		});
		await new Promise((x) => setTimeout(x, 20));
		await Bun.write(join(r, "files", "retry.md"), "retry");
		w.nudge();
		await new Promise((x) => setTimeout(x, 40));
		await w.stop();
		expect(await Bun.file(join(r, "files", "retry.md")).exists()).toBe(true);
		expect([...a.rows.values()][0]).toMatchObject({ status: "failed", error: "index unavailable" });
	});
	test("does not redispatch after a one-time terminal record failure", async () => {
		const r = await root();
		const a = admission();
		let dispatches = 0;
		let records = 0;
		const record = a.record;
		a.record = async function (row) {
			records++;
			if (records === 1) throw new Error("owner unavailable");
			return record.call(this, row);
		};
		const w = startManualInboxWorker({
			root: r,
			admission: a,
			pollMs: 10,
			settleMs: 0,
			dispatchDocument: async () => {
				dispatches++;
				return { outcome: "imported", sourceId: "source:one" };
			},
		});
		await new Promise((x) => setTimeout(x, 20));
		await Bun.write(join(r, "files", "once.md"), "once");
		w.nudge();
		await new Promise((x) => setTimeout(x, 50));
		await w.stop();
		expect(dispatches).toBe(1);
		expect(records).toBe(2);
		expect([...a.rows.values()][0]).toMatchObject({ status: "imported", sourceId: "source:one" });
	});
	test("reconciles a published outcome after restart when terminal persistence stays unavailable", async () => {
		const r = await root();
		const a = admission();
		let dispatches = 0;
		a.record = async () => {
			throw new Error("terminal persistence unavailable");
		};
		const w = startManualInboxWorker({
			root: r,
			admission: a,
			pollMs: 10,
			settleMs: 0,
			dispatchDocument: async () => {
				dispatches++;
				return { outcome: "imported", sourceId: "source:durable" };
			},
		});
		await new Promise((x) => setTimeout(x, 20));
		await Bun.write(join(r, "files", "durable.md"), "durable");
		w.nudge();
		await new Promise((x) => setTimeout(x, 40));
		await w.stop();
		a.record = async (row) => {
			a.rows.set(row.key, row);
		};
		a.enabled = true;
		const w2 = startManualInboxWorker({
			root: r,
			admission: a,
			pollMs: 10,
			settleMs: 0,
			dispatchDocument: async () => {
				dispatches++;
				return { outcome: "imported", sourceId: "source:durable" };
			},
		});
		await new Promise((x) => setTimeout(x, 50));
		await w2.stop();
		expect(dispatches).toBe(1);
		expect([...a.rows.values()][0]).toMatchObject({ status: "imported", sourceId: "source:durable" });
		expect(await Bun.file(join(r, "files", "durable.md")).exists()).toBe(false);
	});
	test("keeps terminal state when unlink fails and removes it on restart", async () => {
		const r = await root();
		const a = admission();
		let failUnlink = true;
		let dispatches = 0;
		const w = startManualInboxWorker({
			root: r,
			admission: a,
			pollMs: 10,
			settleMs: 0,
			unlinkFile: async (path) => {
				if (failUnlink) throw Object.assign(new Error("busy"), { code: "EBUSY" });
				await fsUnlink(path).catch(() => {});
			},
			dispatchDocument: async () => {
				dispatches++;
				return { outcome: "imported", sourceId: "source:two" };
			},
		});
		await new Promise((x) => setTimeout(x, 20));
		await Bun.write(join(r, "files", "left.md"), "left");
		w.nudge();
		await new Promise((x) => setTimeout(x, 40));
		await w.stop();
		expect(dispatches).toBe(1);
		expect([...a.rows.values()][0]?.status).toBe("imported");
		failUnlink = false;
		const w2 = startManualInboxWorker({
			root: r,
			admission: a,
			pollMs: 10,
			settleMs: 0,
			unlinkFile: async (path) => {
				await fsUnlink(path).catch(() => {});
			},
			dispatchDocument: async () => {
				dispatches++;
				return { outcome: "imported", sourceId: "source:two" };
			},
		});
		await new Promise((x) => setTimeout(x, 40));
		await w2.stop();
		expect(dispatches).toBe(1);
		expect(await Bun.file(join(r, "files", "left.md")).exists()).toBe(false);
	});
	test("keeps incomplete temporary files untouched", async () => {
		const r = await root();
		const a = admission();
		await Bun.write(join(r, "files", "x.md.part"), "x");
		const w = startManualInboxWorker({ root: r, admission: a, pollMs: 10 });
		await w.nudge();
		await new Promise((x) => setTimeout(x, 20));
		await w.stop();
		expect(a.calls).toEqual([]);
		expect(await Bun.file(join(r, "files", "x.md.part")).exists()).toBe(true);
	});
});

async function inboxRun(
	hooks: Pick<Parameters<typeof startManualInboxWorker>[0], "unlinkFile" | "renameFile">,
): Promise<{ readonly inbox: string; readonly imported: string[] }> {
	const r = await root();
	const a = admission();
	const inbox = join(r, "files");
	const imported: string[] = [];
	const worker = startManualInboxWorker({
		root: r,
		admission: a,
		pollMs: 10,
		settleMs: 0,
		...hooks,
		dispatchDocument: async (row) => {
			imported.push(new TextDecoder().decode(row.bytes));
			return { outcome: "imported", sourceId: `source:${row.key}` };
		},
	});
	await new Promise((x) => setTimeout(x, 30));
	await writeFile(join(inbox, "note.md"), "old");
	await new Promise((x) => setTimeout(x, 200));
	await worker.stop();
	return { inbox, imported };
}

describe("manual inbox removal", () => {
	test("keeps a file that replaces the entry before it is moved aside", async () => {
		let replaced = false;
		const run = await inboxRun({
			renameFile: async (from, to) => {
				if (!replaced) await writeFile(from, "new");
				replaced = true;
				await rename(from, to);
			},
		});
		expect(run.imported).toEqual(["old", "new"]);
		expect(await readdir(run.inbox)).toEqual([]);
	});

	test("keeps a file that takes the name after the entry is moved aside", async () => {
		let replaced = false;
		let inbox = "";
		const run = await inboxRun({
			renameFile: async (from, to) => {
				inbox = dirname(from);
				await rename(from, to);
			},
			unlinkFile: async (path) => {
				if (!replaced) await writeFile(join(inbox || dirname(path), "note.md"), "new");
				replaced = true;
				await fsUnlink(path);
			},
		});
		expect(run.imported).toEqual(["old", "new"]);
		expect(await readdir(run.inbox)).toEqual([]);
	});

	test("keeps both when a new file takes the name before a changed one is put back", async () => {
		let replaced = false;
		const run = await inboxRun({
			renameFile: async (from, to) => {
				if (replaced) return rename(from, to);
				replaced = true;
				await writeFile(from, "changed");
				await rename(from, to);
				await writeFile(from, "newest");
			},
		});
		expect(run.imported.toSorted()).toEqual(["changed", "newest", "old"]);
		expect(await readdir(run.inbox)).toEqual([]);
	});

	test.each([
		["every numbered name is taken", "note.md", Array.from({ length: 99 }, (_, i) => `note (${i + 2}).md`)],
		["the name is as long as the filesystem allows", `a.${"x".repeat(253)}`, []],
	])("puts a file back when its name is taken and %s", async (_case, name, others) => {
		const r = await root();
		const a = admission();
		a.enabled = true;
		const inbox = join(r, "files");
		const aside = join(inbox, ".signet-removing-left");
		await mkdir(aside, { recursive: true });
		await writeFile(join(aside, name), "held");
		for (const refused of [name, ...others]) await writeFile(join(inbox, refused), "");
		const imported: string[] = [];
		const worker = startManualInboxWorker({
			root: r,
			admission: a,
			pollMs: 10,
			settleMs: 0,
			maxFiles: 200,
			dispatchDocument: async (row) => {
				imported.push(new TextDecoder().decode(row.bytes));
				return { outcome: "imported", sourceId: `source:${row.key}` };
			},
		});
		for (let i = 0; i < 100 && !imported.includes("held"); i++) await new Promise((x) => setTimeout(x, 20));
		await worker.stop();
		expect(imported).toEqual(["held"]);
		expect((await readdir(inbox)).toSorted()).toEqual([name, ...others].toSorted());
	});

	test("puts back a file left aside by a stopped worker", async () => {
		const r = await root();
		const a = admission();
		const inbox = join(r, "files");
		let dispatches = 0;
		let reached = false;
		const start = (unlinkFile?: (path: string) => Promise<void>) =>
			startManualInboxWorker({
				root: r,
				admission: a,
				pollMs: 60_000,
				settleMs: 0,
				unlinkFile,
				dispatchDocument: async () => {
					dispatches++;
					return { outcome: "imported", sourceId: "source:left" };
				},
			});
		a.enabled = true;
		await mkdir(inbox, { recursive: true });
		await writeFile(join(inbox, "note.md"), "left");
		const stopped = start(async () => {
			reached = true;
			throw new Error("process stopped");
		});
		await new Promise((x) => setTimeout(x, 60));
		await stopped.stop();
		expect(reached).toBe(true);
		expect(await Bun.file(join(inbox, "note.md")).exists()).toBe(false);

		const restarted = start();
		await new Promise((x) => setTimeout(x, 100));
		await restarted.stop();

		expect(dispatches).toBe(1);
		expect(await readdir(inbox)).toEqual([]);
	});
});
