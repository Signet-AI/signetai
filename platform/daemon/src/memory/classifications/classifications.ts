import type {
	ClassificationJobProgress,
	ClassificationRecoveryPage,
	ClassificationTarget,
	IsolationCommand,
	IsolationPrincipal,
	IsolationResponses,
} from "@signet/core-binding";
import { attemptAsync } from "@signet/core";
import { IdentityError } from "../../auth/organization-store";
import { isolationPrincipal, type Principal } from "../../auth/principal";
import { logger } from "../../runtime/logging/logger";
import { DbOwnerDeadlineError, isDbOwnerUnavailable, type DbOwnerClient } from "../../db/owner/client";
import { getDbAccessor } from "../../db/owner/accessor";
import { getDbOwnerForAccessor } from "../../db/owner/runtime";

type ClassificationOp =
	| "classification.read"
	| "classification.mutate"
	| "classification.import"
	| "classification.reconcileSupersede";
export type ClassificationCommand = Extract<IsolationCommand, { readonly op: ClassificationOp }>;
type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type Mutation = Extract<ClassificationCommand, { readonly op: "classification.mutate" }>["payload"];
type Import = Extract<ClassificationCommand, { readonly op: "classification.import" }>["payload"];
export type ClassificationMutation = Without<Mutation, "requestId" | "now">;
export type ClassificationImport = Without<Import, "requestId" | "now">;
export type ClassificationCall = <C extends ClassificationCommand>(command: C) => Promise<IsolationResponses[C["op"]]>;

function lane(command: ClassificationCommand) {
	if (command.op === "classification.read")
		return { lane: "read", workloadClass: "foreground", deadlineMs: 5000, estimatedWorkUnits: 1 } as const;
	if (command.op === "classification.import")
		return { lane: "write", workloadClass: "foreground", deadlineMs: 15_000, estimatedWorkUnits: 100 } as const;
	return {
		lane: "maintenance",
		workloadClass: "maintenance",
		deadlineMs: 15 * 60_000,
		estimatedWorkUnits: 10000,
	} as const;
}

export async function classificationCall<C extends ClassificationCommand>(
	command: C,
	suppliedOwner?: DbOwnerClient,
): Promise<IsolationResponses[C["op"]]> {
	const owner = suppliedOwner ?? (await getDbOwnerForAccessor(getDbAccessor()));
	return owner.submit<IsolationResponses[C["op"]]>(
		{ kind: "classification", command },
		{ operation: command.op, ...lane(command) },
	).result;
}

function stamp() {
	return { requestId: `cls_${crypto.randomUUID()}`, now: new Date().toISOString() };
}

export function mutation(
	payload: ClassificationMutation,
): Extract<ClassificationCommand, { readonly op: "classification.mutate" }> {
	return { op: "classification.mutate", payload: { ...payload, ...stamp() } };
}

export function classificationRead(
	principal: IsolationPrincipal,
	read: Extract<ClassificationCommand, { readonly op: "classification.read" }>["payload"]["read"],
): Extract<ClassificationCommand, { readonly op: "classification.read" }> {
	return {
		op: "classification.read",
		payload: {
			reader: { principal, requestedReach: { kind: "all" }, projects: null, now: new Date().toISOString() },
			read,
		},
	};
}

const FORBIDDEN_IMPORT = new Set([
	"permission",
	"not_owner",
	"agent_binding_conflict",
	"project_not_permitted",
	"classified_destination",
]);
const CONFLICTING_IMPORT = new Set([
	"import_classification_conflict",
	"archived_classification",
	"stale_import_binding",
]);

function failureCode(error: unknown, codes: ReadonlySet<string>): string | null {
	if (!(error instanceof Error)) return null;
	const code = Reflect.get(error, "code");
	if (typeof code === "string" && codes.has(code)) return code;
	return codes.has(error.message) ? error.message : null;
}

export async function importClassification(
	payload: ClassificationImport,
): Promise<IsolationResponses["classification.import"]> {
	try {
		return await classificationCall({ op: "classification.import", payload: { ...payload, ...stamp() } });
	} catch (error) {
		const forbidden = failureCode(error, FORBIDDEN_IMPORT);
		if (forbidden) throw new IdentityError(403, forbidden);
		const conflicting = failureCode(error, CONFLICTING_IMPORT);
		if (conflicting) throw new IdentityError(409, conflicting);
		throw error;
	}
}

export function importPrincipal(principal: Principal | undefined): IsolationPrincipal {
	return principal ? isolationPrincipal(principal) : { kind: "local" };
}

export async function readableClassificationsFor(
	inspector: Principal,
	userId: string,
): Promise<readonly { id: string; name: string; why: string }[]> {
	const response = await classificationCall(
		classificationRead(isolationPrincipal(inspector), { op: "readableBy", userId }),
	);
	if (response.op !== "readableBy") throw new Error("classification_response_mismatch");
	return response.result.map(({ id, name }) => ({ id, name, why: "Audience member directly or through a group" }));
}

export function continuation(jobId: string, agentId: string | null): IsolationPrincipal {
	return agentId === null ? { kind: "local" } : { kind: "systemJob", jobId, agentId };
}

export async function rearmClassificationJob(
	jobId: string,
	call: ClassificationCall = classificationCall,
): Promise<void> {
	const response = await admitted(() => call(mutation({ op: "rearm", principal: { kind: "local" }, jobId })));
	if (response.op !== "rearm") throw new Error("classification_response_mismatch");
}

export async function rebuildCompartments(
	principal: IsolationPrincipal,
	agentId: string | null,
): Promise<{ updated: number }> {
	let cursor: { table: number; rowid: number; updated: number } | null = null;
	for (;;) {
		const response: IsolationResponses["classification.mutate"] = await classificationCall(
			mutation({ op: "rebuild", principal, agentId, cursor }),
		);
		if (response.op !== "rebuild") throw new Error("classification_response_mismatch");
		if (response.result.cursor === null) return { updated: response.result.updated };
		cursor = response.result.cursor;
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	}
}

export async function classify(
	principal: IsolationPrincipal,
	target: ClassificationTarget,
	id: string,
	remove = false,
): Promise<{ jobId: string }> {
	const response = await classificationCall(mutation({ op: "enqueue", principal, id, target, remove }));
	if (response.op !== "enqueue") throw new Error("classification_response_mismatch");
	await executeClassificationJob(response.result.jobId, target.agentId);
	return { jobId: response.result.jobId };
}

function settled(progress: ClassificationJobProgress): boolean {
	return progress.status === "complete" || progress.status === "cancelled";
}

type DriveResult =
	| { readonly kind: "settled" }
	| { readonly kind: "released" }
	| {
			readonly kind: "failed";
			readonly error: unknown;
			readonly followUp: string | null;
			readonly pendingFailures: number;
	  };

export interface DriveOptions {
	readonly releaseWhenPending?: boolean;
}

const drivers = new Map<string, Promise<DriveResult>>();
const RELEASED: DriveResult = { kind: "released" };
const MAX_FAILURES = 5;
const TURN_SLOTS = 4;
const turnQueue: (() => void)[] = [];
const backingOff = new Map<string, { readonly failures: number; readonly since: number }>();
let turnsInFlight = 0;
let lifetime = new AbortController();

async function admitted<T>(turn: () => Promise<T>): Promise<T> {
	if (turnsInFlight < TURN_SLOTS) turnsInFlight++;
	else await new Promise<void>((resolve) => turnQueue.push(resolve));
	try {
		return await turn();
	} finally {
		const next = turnQueue.shift();
		if (next) next();
		else turnsInFlight--;
	}
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolve) => {
		if (signal.aborted) return resolve();
		const done = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal.addEventListener("abort", done, { once: true });
	});
}

export async function executeClassificationJob(
	jobId: string,
	agentId: string | null,
	call: ClassificationCall = classificationCall,
	options: DriveOptions = {},
): Promise<void> {
	for (;;) {
		const active = drivers.get(jobId);
		let driver = active;
		if (!driver) {
			driver = driveClassificationJob(jobId, agentId, call, options).finally(() => drivers.delete(jobId));
			drivers.set(jobId, driver);
		}
		const result = await driver;
		if (result.kind === "released") {
			if (options.releaseWhenPending) return;
			if (lifetime.signal.aborted) throw new Error("classification_interrupted");
			if (active) continue;
			return;
		}
		if (result.kind !== "failed") {
			backingOff.delete(jobId);
			return;
		}
		if (result.pendingFailures > 0) backingOff.set(jobId, { failures: result.pendingFailures, since: Date.now() });
		if (result.followUp && result.followUp !== jobId)
			await executeClassificationJob(result.followUp, null, call, options);
		throw result.error;
	}
}

async function driveClassificationJob(
	jobId: string,
	agentId: string | null,
	call: ClassificationCall,
	options: DriveOptions,
): Promise<DriveResult> {
	const { signal } = lifetime;
	const principal = continuation(jobId, agentId);
	let retries = 0;
	let pendingPolls = 0;
	for (;;) {
		if (signal.aborted) return RELEASED;
		let progress: ClassificationJobProgress;
		try {
			const response = await admitted(async () =>
				signal.aborted ? null : call(mutation({ op: "execute", principal, jobId })),
			);
			if (!response) return RELEASED;
			if (response.op !== "execute") throw new Error("classification_response_mismatch");
			progress = response.result;
			retries = 0;
		} catch (error) {
			if (signal.aborted) return RELEASED;
			if (isDbOwnerUnavailable(error) && retries < 5) {
				await pause(100 * 2 ** retries, signal);
				retries++;
				continue;
			}
			const failure = error instanceof Error ? error : new Error(String(error));
			const recorded = await admitted(() =>
				call(mutation({ op: "record-error", principal, jobId, error: failure.message })),
			);
			if (recorded.op !== "record-error") throw new Error("classification_response_mismatch");
			const { status, failures } = recorded.result;
			if (status === "running" && failures < MAX_FAILURES) {
				logger.warn("startup-recovery", "Classification batch failed; retrying its durable cursor", {
					jobId,
					failures,
					error: failure.message,
				});
				await pause(100 * 2 ** Math.min(failures - 1, 4), signal);
				continue;
			}
			logger.error(
				"startup-recovery",
				`Classification job ${jobId} execution failed (${recorded.result.status})`,
				failure,
			);
			return {
				kind: "failed",
				error,
				followUp: recorded.result.followUp ?? null,
				pendingFailures: status === "pending" ? failures : 0,
			};
		}
		if (settled(progress)) return { kind: "settled" };
		if (progress.status === "pending" && options.releaseWhenPending) return RELEASED;
		if (progress.status === "pending") {
			pendingPolls++;
			if (pendingPolls >= 60) {
				await admitted(() =>
					call(mutation({ op: "record-error", principal, jobId, error: "classification_pending_timeout" })),
				);
				throw new Error("classification_pending_timeout");
			}
		} else pendingPolls = 0;
		await pause(
			progress.status === "pending"
				? Math.min(100 * 2 ** Math.min(pendingPolls - 1, 6), 5000)
				: progress.phase === "waiting-vector-projection"
					? 500
					: progress.phase === "preparing-shards"
						? 50
						: 0,
			signal,
		);
	}
}

async function recoveryPage(
	principal: IsolationPrincipal,
	call: ClassificationCall,
	cursor: string | null,
): Promise<ClassificationRecoveryPage> {
	const response = await admitted(() => call(mutation({ op: "recover", principal, cursor })));
	if (response.op !== "recover") throw new Error("classification_response_mismatch");
	return response.result;
}

function reportFailure(message: string, error: unknown): void {
	logger.error("startup-recovery", message, error instanceof Error ? error : new Error(String(error)));
}

export async function resumeClassificationJobs(
	principal: IsolationPrincipal,
	call: ClassificationCall = classificationCall,
): Promise<void> {
	const { signal } = lifetime;
	let cursor: string | null = null;
	while (!signal.aborted) {
		const page: ClassificationRecoveryPage = await recoveryPage(principal, call, cursor);
		for (let start = 0; start < page.jobs.length && !signal.aborted; start += TURN_SLOTS) {
			const settledJobs = await Promise.allSettled(
				page.jobs.slice(start, start + TURN_SLOTS).map((job) => executeClassificationJob(job.jobId, job.agentId, call)),
			);
			for (const outcome of settledJobs)
				if (outcome.status === "rejected" && !signal.aborted)
					reportFailure("Classification recovery job failed; continuing the recovery page", outcome.reason);
		}
		if (page.nextCursor === null) return;
		cursor = page.nextCursor;
	}
}

const RESUMPTION_INTERVAL_MS = 30_000;
let sweepNow: (() => void) | null = null;

function kickClassificationResumption(): void {
	sweepNow?.();
}

export async function reportingUnknownOutcome<T>(mutate: () => Promise<T>): Promise<T> {
	try {
		return await mutate();
	} catch (error) {
		if (error instanceof DbOwnerDeadlineError || isDbOwnerUnavailable(error)) kickClassificationResumption();
		throw error;
	}
}

export interface ClassificationResumption {
	readonly recovered: Promise<boolean>;
	stop(): Promise<void>;
}

export function startClassificationResumption(
	call: ClassificationCall,
	intervalMs = RESUMPTION_INTERVAL_MS,
): ClassificationResumption {
	const principal: IsolationPrincipal = { kind: "local" };
	if (lifetime.signal.aborted) lifetime = new AbortController();
	const owned = lifetime;
	const { signal } = owned;
	let cursor: string | null = null;
	let sweeping: Promise<void> | null = null;
	let again = false;

	const sweep = async (): Promise<void> => {
		const page = await recoveryPage(principal, call, cursor);
		for (const job of page.jobs) {
			if (signal.aborted) return;
			const backoff = backingOff.get(job.jobId);
			const wait = backoff ? intervalMs * 2 ** (backoff.failures - 1) : 0;
			if (drivers.has(job.jobId) || (backoff && Date.now() - backoff.since < wait)) continue;
			void executeClassificationJob(job.jobId, job.agentId, call, { releaseWhenPending: true }).catch(
				(error: unknown) => reportFailure(`Resumed classification job ${job.jobId} failed`, error),
			);
		}
		cursor = page.nextCursor;
	};
	const run = (): void => {
		if (signal.aborted) return;
		if (sweeping) {
			again = true;
			return;
		}
		sweeping = sweep()
			.catch((error: unknown) => reportFailure("Classification resumption sweep failed", error))
			.finally(() => {
				sweeping = null;
				if (!again) return;
				again = false;
				run();
			});
	};

	const timer = setInterval(run, intervalMs);
	timer.unref();
	sweepNow = run;
	const recovered = resumeClassificationJobs(principal, call).then(
		() => !signal.aborted,
		(error: unknown) => {
			reportFailure("Classification recovery stopped", error);
			return !signal.aborted;
		},
	);

	return {
		recovered,
		async stop() {
			owned.abort();
			backingOff.clear();
			clearInterval(timer);
			if (sweepNow === run) sweepNow = null;
			await sweeping;
			await recovered;
			await Promise.allSettled([...drivers.values()]);
		},
	};
}

export function ownerClassificationCall(owner: DbOwnerClient): ClassificationCall {
	return (command) => classificationCall(command, owner);
}
