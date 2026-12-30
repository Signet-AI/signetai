import type { DbOwnerFailureCause } from "./protocol";

export class DbOwnerError extends Error {
	readonly code: string | number;
	readonly sqliteCode?: string | number;
	readonly causeFamily?: DbOwnerFailureCause;

	constructor(code: string | number, message: string, causeFamily?: DbOwnerFailureCause, sqliteCode?: string | number) {
		super(message);
		this.name = "DbOwnerError";
		this.code = code;
		this.sqliteCode = sqliteCode;
		this.causeFamily = causeFamily;
	}
}

export class DbOwnerClosedError extends DbOwnerError {
	constructor(message = "DB owner client is closed") {
		super("DB_OWNER_CLOSED", message);
	}
}

export class DbOwnerReplacingError extends DbOwnerError {
	constructor() {
		super("DB_OWNER_REPLACING", "DB owner is being replaced");
	}
}

export class DbOwnerEpochRetiredError extends DbOwnerError {
	constructor() {
		super("STALE_EPOCH", "another owner took over this workspace");
	}
}

const OWNER_RETIRING_CODES: ReadonlySet<unknown> = new Set([
	"TRANSACTION_ROLLBACK_FAILED",
	"ROLLBACK_FAILED",
	"OWNER_ORPHANED",
	"DB_OWNER_RETIRING",
	"STALE_EPOCH",
]);

export function retiresDbOwner(error: unknown): boolean {
	return error instanceof Error && "code" in error && OWNER_RETIRING_CODES.has(error.code);
}
