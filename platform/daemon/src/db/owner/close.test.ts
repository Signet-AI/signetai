import { expect, spyOn, test } from "bun:test";
import * as core from "@signet/core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, initDbAccessor } from "./accessor";
import { createDbOwnerClient } from "./client";
import {
	closeDbOwner,
	dbOwnerBatch,
	dbOwnerQuery,
	dbOwnerTransaction,
	registerDbOwnerClient,
	startDbOwnerWithRole,
} from "./runtime";

const query = { sql: "SELECT 1", result: "get", readonly: true } as const;
const read = { operation: "test.close", lane: "read", deadlineMs: 100 } as const;
const write = { operation: "test.close", lane: "write", deadlineMs: 100 } as const;

async function reason(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => new Error("operation unexpectedly completed"),
		(error: unknown) => error,
	);
}

async function within(promise: Promise<unknown>): Promise<unknown> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error("operation still pending after 1s")), 1_000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

for (const variant of ["same turn", "next microtask", "accessor only"]) {
	test(`rejects a read at close without spawning another owner (${variant})`, async () => {
		const directory = await mkdtemp(join(tmpdir(), "db-owner-close-"));
		const dbPath = join(directory, "signet.db");
		initDbAccessor(dbPath, { agentsDir: directory });
		const owner = createDbOwnerClient({ dbPath });
		await registerDbOwnerClient(dbPath, owner);
		await owner.start();
		const spawn = spyOn(core, "spawnHidden");
		try {
			const result = reason(dbOwnerQuery(query, read));
			if (variant === "next microtask") await Promise.resolve();
			const closing = closeDbAccessor().then(async () => {
				if (variant !== "accessor only") await closeDbOwner();
			});
			const [outcome] = await Promise.all([within(result), closing]);
			expect(outcome).toMatchObject({ code: "DB_OWNER_CLOSED" });
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			spawn.mockRestore();
			await closeDbAccessor();
			await closeDbOwner();
			await rm(directory, { recursive: true, force: true });
		}
	});
}

test("queries, transactions and batches fail closed after accessor shutdown", async () => {
	const directory = await mkdtemp(join(tmpdir(), "db-owner-close-"));
	try {
		initDbAccessor(join(directory, "signet.db"), { agentsDir: directory });
		await closeDbAccessor();
		const spawn = spyOn(core, "spawnHidden");
		try {
			const results = await Promise.all([
				within(reason(dbOwnerQuery(query, read))),
				within(reason(dbOwnerQuery(query, write))),
				within(reason(dbOwnerTransaction([query], write))),
				within(reason(dbOwnerBatch([query], write))),
			]);
			for (const result of results) expect(result).toMatchObject({ code: "DB_OWNER_CLOSED" });
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			spawn.mockRestore();
			await closeDbOwner();
		}
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("the job deadline includes startup and closing rejects startup waiters", async () => {
	const directory = await mkdtemp(join(tmpdir(), "db-owner-close-"));
	const dbPath = join(directory, "signet.db");
	const workerPath = join(directory, "silent-worker.ts");
	await Bun.write(workerPath, "for await (const _ of console) process.exit(0);");
	initDbAccessor(dbPath, { agentsDir: directory });
	const owner = createDbOwnerClient({ dbPath, workerPath });
	await registerDbOwnerClient(dbPath, owner);
	const start1 = reason(owner.start());
	const start2 = reason(owner.start());
	try {
		expect(await within(reason(dbOwnerQuery(query, read)))).toMatchObject({ code: "DB_OWNER_DEADLINE" });
	} finally {
		await closeDbAccessor();
		await rm(directory, { recursive: true, force: true });
	}
	for (const result of [start1, start2]) expect(await within(result)).toMatchObject({ code: "DB_OWNER_CLOSED" });
	expect(owner.health()).toMatchObject({ state: "closed", pid: null, generation: 1 });
});

test("a rejected close does not poison later closes or starts", async () => {
	const directory = await mkdtemp(join(tmpdir(), "db-owner-close-"));
	const dbPath = join(directory, "signet.db");
	const owner = createDbOwnerClient({ dbPath });
	const failure = new Error("close failed once");
	const close = spyOn(owner, "close").mockImplementationOnce(async () => {
		throw failure;
	});
	try {
		await registerDbOwnerClient(dbPath, owner);
		const closing = closeDbOwner(dbPath);
		expect(await reason(closing)).toBe(failure);
		await closeDbOwner(dbPath);
		await registerDbOwnerClient(dbPath, owner);
		await closeDbOwner();
		expect(close).toHaveBeenCalledTimes(2);
		const reopened = await startDbOwnerWithRole(dbPath, "generic");
		expect(reopened.health().state).toBe("ready");
	} finally {
		close.mockRestore();
		await owner.close();
		await Promise.allSettled([closeDbOwner(dbPath)]);
		await rm(directory, { recursive: true, force: true });
	}
});

test("path close fences an explicit replacement after an owner failure", async () => {
	const directory = await mkdtemp(join(tmpdir(), "db-owner-close-"));
	const dbPath = join(directory, "signet.db");
	const workerPath = join(directory, "fatal-worker.ts");
	await Bun.write(
		workerPath,
		`
		console.log(JSON.stringify({ type: "ready", pid: process.pid }));
		for await (const line of console) {
			if (JSON.parse(line).type === "submit") {
				console.log(JSON.stringify({ type: "fatal", error: { code: "TEST_FATAL", message: "owner failed" } }));
			}
		}
	`,
	);
	try {
		const owner = await startDbOwnerWithRole(dbPath, "generic", { workerPath });
		const job = owner.submit({ kind: "query", statement: query }, { ...read, deadlineMs: 1_000 });
		expect(await within(reason(job.result))).toMatchObject({ code: "TEST_FATAL" });
		const spawn = spyOn(core, "spawnHidden");
		try {
			const replacement = within(reason(startDbOwnerWithRole(dbPath, "generic", { workerPath })));
			const closing = closeDbOwner(dbPath);
			const duringClose = within(reason(startDbOwnerWithRole(dbPath, "generic", { workerPath })));
			const [before, during] = await Promise.all([replacement, duringClose, closing]);
			expect(before).toMatchObject({ code: "DB_OWNER_CLOSED" });
			expect(during).toMatchObject({ code: "DB_OWNER_CLOSED" });
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			spawn.mockRestore();
		}
		const reopened = await startDbOwnerWithRole(dbPath, "generic", { workerPath });
		expect(reopened.health().state).toBe("ready");
	} finally {
		await closeDbOwner(dbPath);
		await rm(directory, { recursive: true, force: true });
	}
});
