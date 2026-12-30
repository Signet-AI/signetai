import { expect, spyOn, test } from "bun:test";
import * as core from "@signet/core";
import { ChildProcess } from "node:child_process";
import { copyFile, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { closeDbAccessor, initDbAccessor, initDbAccessorLite } from "./accessor";
import { registerDbAccessorCloseParticipant } from "./accessor-lifecycle";
import { createDbOwnerClient, isDbOwnerUnavailable } from "./client";
import {
	closeDbOwner,
	dbOwnerBatch,
	dbOwnerQuery,
	dbOwnerTransaction,
	getDbOwner,
	registerDbOwnerClient,
	startDbOwner,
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

class OwnerTransport extends ChildProcess {
	override stdin = new PassThrough();
	override stdout = new PassThrough();

	event(event: object): void {
		this.stdout.write(`${JSON.stringify(event)}\n`);
	}

	reap(): void {
		this.emit("close", 0, null);
	}

	override kill(): boolean {
		return true;
	}
}

async function withOwnerTransport(
	run: (owner: ReturnType<typeof createDbOwnerClient>, child: OwnerTransport) => Promise<void>,
) {
	const directory = await mkdtemp(join(tmpdir(), "db-owner-transport-"));
	const child = new OwnerTransport();
	const spawn = spyOn(core, "spawnHidden").mockReturnValue(child);
	const owner = createDbOwnerClient({ dbPath: join(directory, "signet.db") });
	try {
		const started = owner.start();
		child.event({ type: "ready", pid: 42 });
		await started;
		await run(owner, child);
		expect(spawn).toHaveBeenCalledTimes(1);
	} finally {
		spawn.mockRestore();
		const closing = owner.close();
		child.reap();
		await closing;
		await rm(directory, { recursive: true, force: true });
	}
}

test("close rejects queued jobs and distinguishes in-flight reads from writes", async () => {
	await withOwnerTransport(async (owner, child) => {
		const request = { kind: "query", statement: query } as const;
		const deadlineMs = 10_000;
		const received: string[] = [];
		const dispatched = Promise.withResolvers<void>();
		child.stdin.on("data", (chunk: Buffer) => {
			const line = chunk.toString();
			if (!line.includes('"type":"submit"')) return;
			received.push(line);
			if (received.length === 2) dispatched.resolve();
		});
		const inflightRead = owner.submit(request, { ...read, deadlineMs });
		const inflightWrite = owner.submit(request, { ...write, deadlineMs });
		const readResult = reason(inflightRead.result);
		const writeResult = reason(inflightWrite.result);
		await within(dispatched.promise);
		expect(received[0]).toContain(inflightRead.job.id);
		expect(received[1]).toContain(inflightWrite.job.id);
		const queuedRead = reason(owner.submit(request, { ...read, deadlineMs }).result);
		const queuedWrite = reason(owner.submit(request, { ...write, deadlineMs }).result);
		const closing = owner.close();
		try {
			expect(await within(queuedRead)).toMatchObject({ code: "DB_OWNER_CLOSED" });
			expect(await within(queuedWrite)).toMatchObject({ code: "DB_OWNER_CLOSED" });
			expect(await within(readResult)).toMatchObject({ code: "DB_OWNER_CLOSED" });
			expect(await within(writeResult)).toMatchObject({
				code: "DB_OWNER_DIED",
				message: expect.stringContaining("outcome may be unknown"),
			});
			expect(received).toHaveLength(2);
			const afterClose = reason(Promise.resolve().then(() => owner.submit(request, read)));
			expect(await within(afterClose)).toMatchObject({ code: "DB_OWNER_CLOSED" });
		} finally {
			child.reap();
			await closing;
		}
	});
});

test("close waits for a killed owner that a slow disk keeps alive", async () => {
	await withOwnerTransport(async (owner, child) => {
		const kill = spyOn(child, "kill");
		const reaping = setTimeout(() => child.reap(), 1_500);
		try {
			await owner.close();
			expect(kill).toHaveBeenCalledWith("SIGKILL");
			expect(owner.health()).toMatchObject({ state: "closed", pid: null });
		} finally {
			clearTimeout(reaping);
			child.reap();
		}
	});
});

test("close does not accept a late ready event", async () => {
	await withOwnerTransport(async (owner, child) => {
		const closing = owner.close();
		try {
			child.event({ type: "ready", pid: 99 });
			expect(owner.health().pid).toBe(42);
			expect(owner.health().state).not.toBe("ready");
		} finally {
			child.reap();
			await closing;
		}
	});
});

test("close releases a restart waiting for retired transport reaping", async () => {
	await withOwnerTransport(async (owner, child) => {
		child.event({ type: "fatal", error: { code: "TEST_FATAL", message: "owner failed" } });
		expect(owner.health().state).toBe("failed");
		const restarting = reason(owner.start());
		const closing = owner.close();
		try {
			await expect(Promise.race([restarting, Bun.sleep(100).then(() => "pending")])).resolves.toMatchObject({
				code: "DB_OWNER_CLOSED",
			});
		} finally {
			child.reap();
			await closing;
		}
	});
});

test("a lookup before startup reports not initialized without spawning", async () => {
	const spawn = spyOn(core, "spawnHidden");
	try {
		expect(await reason(getDbOwner())).toMatchObject({ code: "DB_OWNER_NOT_INITIALIZED" });
		expect(spawn).not.toHaveBeenCalled();
	} finally {
		spawn.mockRestore();
	}
});

test("lookup keeps the owner of a newly created database and rejects a replacement", async () => {
	const directory = await mkdtemp(join(tmpdir(), "db-owner-identity-"));
	const dbPath = join(directory, "signet.db");
	const originalPath = join(directory, "original.db");
	try {
		await expect(stat(dbPath)).rejects.toMatchObject({ code: "ENOENT" });
		const owner = await startDbOwner(dbPath);
		await owner.initialize(directory);
		expect(await getDbOwner(dbPath)).toBe(owner);
		await rename(dbPath, originalPath);
		await copyFile(originalPath, dbPath);
		await expect(getDbOwner(dbPath)).rejects.toMatchObject({
			code: "DB_OWNER_DIED",
			message: "DB owner database was replaced",
		});
	} finally {
		await closeDbOwner(dbPath);
		await rm(directory, { recursive: true, force: true });
	}
});

for (const accessor of [false, true]) {
	test(`a lookup reports an active owner replacement (accessor=${accessor})`, async () => {
		const directory = await mkdtemp(join(tmpdir(), "db-owner-replacing-"));
		const dbPath = join(directory, "signet.db");
		const owner = createDbOwnerClient({ dbPath });
		const hold = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		const close = spyOn(owner, "close").mockImplementationOnce(() => {
			entered.resolve();
			return hold.promise;
		});
		try {
			if (accessor) {
				const previous = createDbOwnerClient({ dbPath });
				await previous.initialize(directory);
				initDbAccessorLite(
					dbPath,
					"builtin:sqlite-vec",
					() => previous.health(),
					() => {},
				);
				await previous.close();
			}
			await registerDbOwnerClient(dbPath, owner);
			const replacing = startDbOwnerWithRole(dbPath, "generic");
			const settled = reason(replacing);
			try {
				await within(entered.promise);
				const lookup = await within(reason(getDbOwner(accessor ? undefined : dbPath)));
				expect(lookup).toMatchObject({ code: "DB_OWNER_REPLACING" });
				expect(isDbOwnerUnavailable(lookup)).toBe(true);
				expect(await within(reason(registerDbOwnerClient(dbPath, owner)))).toMatchObject({
					code: "DB_OWNER_REPLACING",
				});
			} finally {
				hold.resolve();
				await settled;
			}
			const replacement = await replacing;
			await replacement.initialize(directory);
			expect(replacement.health()).toMatchObject({ state: "ready", databaseReady: true });
		} finally {
			close.mockRestore();
			await owner.close();
			if (accessor) await closeDbAccessor();
			else await closeDbOwner(dbPath);
			await rm(directory, { recursive: true, force: true });
		}
	});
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

test("a path close does not revive the owner through a still-open accessor", async () => {
	const directory = await mkdtemp(join(tmpdir(), "db-owner-close-"));
	const dbPath = join(directory, "signet.db");
	initDbAccessor(dbPath, { agentsDir: directory });
	const owner = createDbOwnerClient({ dbPath });
	try {
		await registerDbOwnerClient(dbPath, owner);
		await closeDbOwner(dbPath);
		expect(await within(reason(dbOwnerQuery(query, read)))).toMatchObject({ code: "DB_OWNER_CLOSED" });
	} finally {
		await closeDbAccessor();
		await rm(directory, { recursive: true, force: true });
	}
});

let holdAccessorClose: Promise<void> | undefined;
registerDbAccessorCloseParticipant({ name: "test-hold-before-owner-close", order: 99, close: () => holdAccessorClose });

test("an admitted lookup fails while earlier accessor close participants are draining", async () => {
	const directory = await mkdtemp(join(tmpdir(), "db-owner-close-"));
	const dbPath = join(directory, "signet.db");
	initDbAccessor(dbPath, { agentsDir: directory });
	const owner = createDbOwnerClient({ dbPath });
	await registerDbOwnerClient(dbPath, owner);
	const hold = Promise.withResolvers<void>();
	holdAccessorClose = hold.promise;
	const result = reason(dbOwnerQuery(query, read));
	const closing = closeDbAccessor();
	try {
		expect(await within(result)).toMatchObject({ code: "DB_OWNER_CLOSED" });
	} finally {
		holdAccessorClose = undefined;
		hold.resolve();
		await closing;
		await rm(directory, { recursive: true, force: true });
	}
});

test("queries, transactions and batches report uninitialized after accessor shutdown", async () => {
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
			for (const result of results) expect(result).toMatchObject({ code: "DB_OWNER_NOT_INITIALIZED" });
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
