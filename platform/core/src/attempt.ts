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
	exec(sql: string): unknown;
}

export function rollbackActiveTransaction(db: RollbackTarget): void {
	if (db.inTransaction !== false) attempt(() => db.exec("ROLLBACK"));
}
