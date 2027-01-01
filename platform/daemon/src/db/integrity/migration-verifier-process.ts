import { realpath, stat, statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { spawnHidden } from "@signet/core";
import {
	verifyMigrationSnapshot,
	type IntegrityCheckResponse,
	type MaintenanceBudget,
	type MigrationVerifier,
} from "@signet/core-binding";
import { dbOwnerWorkerArguments, type DbOwnerClient } from "../owner/client";

const MIN_WAL_ALLOWANCE = 256 * 1024 * 1024;
const WAL_ALLOWANCE_DIVISOR = 8;
const SAMPLE_MS = 100;
const MAX_OUTPUT_BYTES = 256 * 1024;
const CORRUPTION_EXIT = 11;
let active: { stop: (reason: string) => void; settled: Promise<void> } | null = null;

export function isCorruptionError(error: unknown): boolean {
	if (typeof error === "object" && error !== null) {
		const code = ("sqliteCode" in error ? error.sqliteCode : undefined) ?? ("code" in error ? error.code : undefined);
		if (typeof code === "number") return (code & 0xff) === 11 || (code & 0xff) === 26;
		if (typeof code === "string") {
			const normalized = code.toUpperCase();
			return (
				normalized === "11" ||
				normalized === "26" ||
				normalized.startsWith("SQLITE_CORRUPT") ||
				normalized === "SQLITE_NOTADB"
			);
		}
	}
	const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
	return ["database disk image is malformed", "file is not a database", "database disk image malformed"].some(
		(signature) => message.includes(signature),
	);
}

export function migrationVerifierRunning(): boolean {
	return active !== null;
}

export function stopMigrationVerifier(reason = "Daemon is shutting down"): Promise<void> | undefined {
	const run = active;
	run?.stop(reason);
	return run?.settled;
}

function checkedResponse(value: unknown, ticket: MigrationVerifier): IntegrityCheckResponse {
	if (typeof value !== "object" || value === null || !("verifier" in value) || !("check" in value))
		throw new Error("Invalid migration verifier output");
	const { verifier, check } = value;
	if (
		typeof verifier !== "object" ||
		verifier === null ||
		Object.entries(ticket).some(([key, expected]) => Reflect.get(verifier, key) !== expected)
	)
		throw new Error("Invalid migration verifier ticket");
	if (
		typeof check !== "object" ||
		check === null ||
		!("phase" in check) ||
		check.phase !== "complete" ||
		!("ok" in check) ||
		typeof check.ok !== "boolean" ||
		!("checked" in check) ||
		typeof check.checked !== "number" ||
		!Number.isSafeInteger(check.checked) ||
		check.checked <= 0 ||
		!("schemaVersion" in check) ||
		typeof check.schemaVersion !== "number" ||
		!Number.isInteger(check.schemaVersion) ||
		check.schemaVersion < 0 ||
		check.schemaVersion > 0xffffffff ||
		!("messages" in check) ||
		!Array.isArray(check.messages) ||
		!check.messages.every((item: unknown) => typeof item === "string")
	)
		throw new Error("Invalid or incomplete migration verifier output");
	return {
		schemaVersion: check.schemaVersion,
		phase: check.phase,
		ok: check.ok,
		checked: check.checked,
		messages: check.messages,
	};
}

export async function runMigrationVerifierWorker(): Promise<void> {
	process.stdin.once("end", () => process.exit(1));
	process.stdin.once("error", () => process.exit(1));
	process.stdin.resume();
	try {
		const path = process.env.SIGNET_MIGRATION_VERIFIER_DB;
		if (path === undefined) throw new Error("Migration verifier database is missing");
		const result = await verifyMigrationSnapshot(path, process.env.SIGNET_MIGRATION_VERIFIER ?? "");
		await new Promise<void>((resolve, reject) => {
			process.stdout.write(JSON.stringify(result), (error) => (error ? reject(error) : resolve()));
		});
		process.exit(0);
	} catch (error) {
		const code = isCorruptionError(error) ? CORRUPTION_EXIT : 1;
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`, () => process.exit(code));
	}
}

async function walBytes(path: string): Promise<number> {
	try {
		return (await stat(`${path}-wal`)).size;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0;
		throw error;
	}
}

async function diskWalAllowance(directory: string): Promise<number> {
	const { bavail, bsize } = await statfs(directory);
	const allowance = Math.floor((bavail * bsize) / 2);
	if (!Number.isFinite(allowance) || allowance < 0 || bsize <= 0)
		throw new Error("Could not measure free space for migration verifier WAL growth");
	return allowance;
}

interface MigrationVerifierOptions {
	readonly owner: DbOwnerClient;
	readonly database: string;
	readonly verifier: MigrationVerifier;
	readonly budget: MaintenanceBudget;
	readonly signal?: AbortSignal;
	readonly log?: (message: string, details: Record<string, unknown>) => void;
}

export async function verifyWithHelper(options: MigrationVerifierOptions): Promise<IntegrityCheckResponse> {
	const { owner, verifier, budget, signal, log } = options;
	const generation = owner.health().generation;
	const database = await realpath(options.database);
	const directory = dirname(database);
	const baseline = await walBytes(database);
	let allowance = Math.min(
		Math.max(MIN_WAL_ALLOWANCE, Math.floor((await stat(database)).size / WAL_ALLOWANCE_DIVISOR)),
		await diskWalAllowance(directory),
	);
	if (allowance === 0) throw new Error("No free space for migration verifier WAL growth");
	if (active !== null) throw new Error("A migration verifier is already running");
	signal?.throwIfAborted();
	const current = (): boolean => {
		const state = owner.health();
		return (
			state.generation === generation &&
			state.state === "ready" &&
			state.coreEpoch === verifier.ownerEpoch &&
			state.staleEpoch !== true
		);
	};
	if (!current()) throw new Error("Migration verifier owner is no longer live");
	const child = spawnHidden(process.execPath, dbOwnerWorkerArguments(undefined), {
		env: {
			...process.env,
			SIGNET_MIGRATION_VERIFIER_DB: database,
			SIGNET_MIGRATION_VERIFIER: JSON.stringify([verifier, budget]),
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let reason: string | undefined;
	const stop = (message: string): void => {
		if (reason !== undefined) return;
		reason = message;
		child.kill("SIGKILL");
	};
	const abort = (): void => stop("Migration verifier was cancelled");
	const deadline = setTimeout(() => stop("Migration verifier exceeded its deadline"), budget.deadlineMs);
	let peak = baseline;
	let sampling: Promise<void> | undefined;
	const sample = (): Promise<void> =>
		(sampling ??= (async () => {
			if (!current()) stop("Migration verifier owner was replaced");
			peak = Math.max(peak, await walBytes(database));
			allowance = Math.min(allowance, await diskWalAllowance(directory));
			if (peak - baseline >= allowance) stop("Migration verifier exceeded its WAL growth allowance");
		})()
			.catch((error: unknown) => stop(error instanceof Error ? error.message : String(error)))
			.finally(() => {
				sampling = undefined;
			}));
	const sampleTimer = setInterval(() => {
		void sample();
	}, SAMPLE_MS);
	signal?.addEventListener("abort", abort, { once: true });
	child.stdin?.on("error", abort);
	let output = "";
	let bytes = 0;
	let diagnostic = "";
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		bytes += Buffer.byteLength(chunk);
		if (bytes > MAX_OUTPUT_BYTES) stop("Migration verifier output exceeded its limit");
		else output += chunk;
	});
	child.stderr?.setEncoding("utf8");
	child.stderr?.on("data", (chunk: string) => {
		diagnostic = `${diagnostic}${chunk}`.slice(-4096);
	});
	child.once("error", (error) => stop(error.message));
	const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
	active = { stop, settled: closed.then(() => {}) };
	try {
		log?.("Migration integrity verifier started", { pid: child.pid, checkId: verifier.checkId });
		const code = await closed;
		if (code === CORRUPTION_EXIT) throw Object.assign(new Error(diagnostic.trim()), { sqliteCode: CORRUPTION_EXIT });
		const check = code === 0 ? checkedResponse(JSON.parse(output), verifier) : undefined;
		if (check?.ok === false) return check;
		await sample();
		if (check === undefined || reason !== undefined)
			throw new Error(reason ?? `Migration verifier exited (${code}): ${diagnostic.trim()}`);
		return check;
	} finally {
		clearInterval(sampleTimer);
		clearTimeout(deadline);
		signal?.removeEventListener("abort", abort);
		active = null;
		log?.("Migration integrity verifier stopped", {
			walBaselineBytes: baseline,
			walPeakBytes: peak,
			walGrowthAllowanceBytes: allowance,
			reason,
		});
	}
}
