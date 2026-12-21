import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { attempt, attemptAsync, rollbackActiveTransaction, TransactionRollbackError } from "./attempt";

test("attempt preserves values and maps expected misses to undefined", () => {
	const value = { found: true };
	expect(attempt(() => value)).toBe(value);
	expect(
		attempt(() => {
			throw new Error("missing");
		}),
	).toBeUndefined();
});

test("attemptAsync awaits values and catches throws and rejections", async () => {
	const value = { found: true };
	expect(await attemptAsync(async () => value)).toBe(value);
	expect(
		await attemptAsync(() => {
			throw new Error("missing");
		}),
	).toBeUndefined();
	expect(await attemptAsync(() => Promise.reject(new Error("missing")))).toBeUndefined();
});

function faultyRollback(db: Database, inTransaction: () => boolean) {
	return {
		get inTransaction(): boolean {
			return inTransaction();
		},
		exec(sql: string): void {
			if (sql === "ROLLBACK") throw new Error("injected rollback failure");
			db.exec(sql);
		},
	};
}

test("a failed rollback that leaves the transaction active surfaces both errors", () => {
	const db = new Database(":memory:");
	try {
		db.exec("CREATE TABLE t(x)");
		db.exec("BEGIN IMMEDIATE");
		db.exec("INSERT INTO t VALUES (1)");
		const original = new Error("statement failed");
		let thrown: unknown;
		try {
			rollbackActiveTransaction(
				faultyRollback(db, () => db.inTransaction),
				original,
			);
		} catch (error) {
			thrown = error;
		}
		expect(db.inTransaction).toBe(true);
		expect(thrown).toBeInstanceOf(TransactionRollbackError);
		if (!(thrown instanceof TransactionRollbackError)) throw new Error("expected a rollback error");
		expect(thrown.original).toBe(original);
		expect(thrown.message).toBe("statement failed");
		expect(String(thrown.cleanup)).toContain("injected rollback failure");
	} finally {
		db.close();
	}
});

test("a throwing inTransaction getter never replaces the original error", () => {
	const db = new Database(":memory:");
	try {
		db.exec("BEGIN IMMEDIATE");
		const original = new Error("statement failed");
		const target = {
			get inTransaction(): boolean {
				throw new Error("getter failed");
			},
			exec(sql: string): void {
				db.exec(sql);
			},
		};
		expect(() => rollbackActiveTransaction(target, original)).not.toThrow();
		expect(db.inTransaction).toBe(false);
		let thrown: unknown;
		try {
			rollbackActiveTransaction(
				{
					...faultyRollback(db, () => true),
					get inTransaction(): boolean {
						throw new Error("getter failed");
					},
				},
				original,
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(TransactionRollbackError);
		if (!(thrown instanceof TransactionRollbackError)) throw new Error("expected a rollback error");
		expect(thrown.original).toBe(original);
	} finally {
		db.close();
	}
});

test("a rollback after SQLite already ended the transaction keeps the original error", () => {
	const db = new Database(":memory:");
	try {
		expect(() =>
			rollbackActiveTransaction(
				faultyRollback(db, () => false),
				new Error("statement failed"),
			),
		).not.toThrow();
		expect(() =>
			rollbackActiveTransaction(
				{
					inTransaction: undefined,
					exec(sql: string): void {
						db.exec(sql);
					},
				},
				new Error("statement failed"),
			),
		).toThrow(TransactionRollbackError);
	} finally {
		db.close();
	}
});
