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
import { isDbOwnerUnavailable, type DbOwnerClient } from "../../db/owner/client";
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

export async function executeClassificationJob(
	jobId: string,
	agentId: string | null,
	call: ClassificationCall = classificationCall,
): Promise<void> {
	const principal = continuation(jobId, agentId);
	let retries = 0;
	let pendingPolls = 0;
	for (;;) {
		let progress: ClassificationJobProgress;
		try {
			const response = await call(mutation({ op: "execute", principal, jobId }));
			if (response.op !== "execute") throw new Error("classification_response_mismatch");
			progress = response.result;
			retries = 0;
		} catch (error) {
			if (isDbOwnerUnavailable(error) && retries < 5) {
				await new Promise<void>((resolve) => setTimeout(resolve, 100 * 2 ** retries));
				retries++;
				continue;
			}
			const failure = error instanceof Error ? error : new Error(String(error));
			const recorded = await call(mutation({ op: "record-error", principal, jobId, error: failure.message }));
			if (recorded.op !== "record-error") throw new Error("classification_response_mismatch");
			if (recorded.result.status === "running" && recorded.result.failures < 5) {
				logger.warn("startup-recovery", "Classification batch failed; retrying its durable cursor", {
					jobId,
					failures: recorded.result.failures,
					error: failure.message,
				});
				await new Promise<void>((resolve) => setTimeout(resolve, 100 * 2 ** Math.min(recorded.result.failures - 1, 4)));
				continue;
			}
			logger.error(
				"startup-recovery",
				`Classification job ${jobId} execution failed (${recorded.result.status})`,
				failure,
			);
			const followUp = recorded.result.followUp;
			if (followUp && followUp !== jobId)
				await executeClassificationJob(followUp, null, call).catch((followUpError: unknown) =>
					logger.error(
						"startup-recovery",
						`Classification follow-up ${followUp} of ${jobId} failed`,
						followUpError instanceof Error ? followUpError : new Error(String(followUpError)),
					),
				);
			throw error;
		}
		if (settled(progress)) return;
		if (progress.status === "pending") {
			pendingPolls++;
			if (pendingPolls >= 60) {
				await call(mutation({ op: "record-error", principal, jobId, error: "classification_pending_timeout" }));
				throw new Error("classification_pending_timeout");
			}
		} else pendingPolls = 0;
		await new Promise<void>((resolve) =>
			setTimeout(
				resolve,
				progress.status === "pending"
					? Math.min(100 * 2 ** Math.min(pendingPolls - 1, 6), 5000)
					: progress.phase === "waiting-vector-projection"
						? 500
						: progress.phase === "preparing-shards"
							? 50
							: 0,
			),
		);
	}
}

export async function resumeClassificationJobs(
	principal: IsolationPrincipal,
	call: ClassificationCall = classificationCall,
): Promise<void> {
	let cursor: string | null = null;
	for (;;) {
		const response: IsolationResponses["classification.mutate"] = await call(
			mutation({ op: "recover", principal, cursor }),
		);
		if (response.op !== "recover") throw new Error("classification_response_mismatch");
		const page: ClassificationRecoveryPage = response.result;
		for (let start = 0; start < page.jobs.length; start += 4) {
			const settledJobs = await Promise.allSettled(
				page.jobs.slice(start, start + 4).map((job) => executeClassificationJob(job.jobId, job.agentId, call)),
			);
			for (const outcome of settledJobs)
				if (outcome.status === "rejected")
					logger.error(
						"startup-recovery",
						"Classification recovery job failed; continuing the recovery page",
						outcome.reason instanceof Error ? outcome.reason : new Error(String(outcome.reason)),
					);
		}
		if (page.nextCursor === null) return;
		cursor = page.nextCursor;
	}
}

export async function startClassificationRecovery(owner: DbOwnerClient): Promise<void> {
	await attemptAsync(async () => {
		try {
			await resumeClassificationJobs({ kind: "local" }, (command) => classificationCall(command, owner));
		} catch (error) {
			logger.error(
				"startup-recovery",
				"Classification recovery stopped",
				error instanceof Error ? error : new Error(String(error)),
			);
			throw error;
		}
	});
}
