export function attempt<T>(fn: () => T): T | undefined {
	try {
		return fn();
	} catch {
		return undefined;
	}
}

export async function attemptAsync<T>(fn: () => Promise<T>): Promise<T | undefined> {
	try {
		return await fn();
	} catch {
		return undefined;
	}
}

export interface RollbackTarget {
	readonly inTransaction?: boolean;
	exec?(sql: string): unknown;
}

export class TransactionRollbackError extends Error {
	readonly code = "TRANSACTION_ROLLBACK_FAILED";
	constructor(
		readonly original: unknown,
		readonly cleanup: unknown,
	) {
		super(original instanceof Error ? original.message : String(original), { cause: original });
		this.name = "TransactionRollbackError";
	}
}

export function transactionActive(db: RollbackTarget): boolean | undefined {
	const active = attempt(() => db.inTransaction);
	return typeof active === "boolean" ? active : undefined;
}

export function rollbackActiveTransaction(db: RollbackTarget, original: unknown): void {
	if (transactionActive(db) === false) return;
	try {
		db.exec?.("ROLLBACK");
	} catch (cleanup) {
		if (transactionActive(db) !== false) throw new TransactionRollbackError(original, cleanup);
	}
}
