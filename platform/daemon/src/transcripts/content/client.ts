import { randomUUID } from "node:crypto";
import { totalmem } from "node:os";
import { Worker } from "node:worker_threads";
import {
	CONTENT_COMPUTE_INLINE_CHARS,
	attachLargeStrings,
	contentComputeChars,
	detachLargeStrings,
	needsTurnPlanExchange,
	runContentCompute,
	stringFields,
	stringFrame,
	type ContentComputeRequest,
	type ContentComputeResult,
	type TurnPlanMessage,
	type TurnPlanExchange,
} from "./compute";
import { resolveEmbeddedWorkerPath } from "../../runtime/update/native-runtime-assets";
import { type ClientTranscriptRefusal, ClientTranscriptRefusedError } from "../capture/client-file";

const IDLE_TERMINATE_MS = 5_000;
const MEMORY_SAMPLE_MS = 25;
const MEBIBYTE = 1024 * 1024;
const DEFAULT_MEMORY_LIMIT_BYTES = Math.min(8 * 1024 * MEBIBYTE, Math.floor(totalmem() / 2));
const TURN_PLAN_MEMORY_LIMIT_BYTES = 3 * 1024 * MEBIBYTE;

type Reply<Value> =
	| ({ readonly id: number; readonly kind: "strings"; readonly count: number } & Readonly<Record<string, unknown>>)
	| { readonly id: number; readonly kind: "done"; readonly token: string; readonly holder: { result: Value } }
	| { readonly id: number; readonly kind: "exchange"; readonly message: TurnPlanMessage }
	| {
			readonly id: number;
			readonly kind: "error";
			readonly error: string;
			readonly refusal?: ClientTranscriptRefusal;
	  };

interface ComputeJob {
	readonly id: number;
	readonly request: ContentComputeRequest;
	readonly onMessage: (reply: Reply<never>) => void;
	readonly reject: (error: unknown) => void;
	readonly detach: () => void;
	attached: Worker | null;
}

export class ContentComputeMemoryError extends Error {
	readonly code = "content_compute_memory_limit";
	constructor(limitBytes: number) {
		super(`Content compute worker exceeded its ${Math.round(limitBytes / MEBIBYTE)} MiB memory limit`);
		this.name = "ContentComputeMemoryError";
	}
}

export interface ContentComputeClient {
	compute<Request extends ContentComputeRequest>(
		request: Request,
		signal?: AbortSignal,
		exchange?: TurnPlanExchange,
	): Promise<ContentComputeResult<Request>>;
	stop(): Promise<void>;
}

function workerUrl(): string | URL {
	return (
		resolveEmbeddedWorkerPath("content-compute-worker") ??
		new URL(`./content-compute-worker.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url)
	);
}

export function createContentComputeClient(options: { readonly memoryLimitBytes: number }): ContentComputeClient {
	const memoryLimitBytes = options.memoryLimitBytes;
	let worker: Worker | null = null;
	const closingReaders = new Set<Worker>();
	let active: ComputeJob | null = null;
	let nextId = 0;
	let idleTimer: ReturnType<typeof setTimeout> | null = null;
	let memoryWatch: ReturnType<typeof setInterval> | null = null;
	const queue: ComputeJob[] = [];

	const clearIdle = (): void => {
		if (idleTimer) clearTimeout(idleTimer);
		idleTimer = null;
	};

	const stopMemoryWatch = (): void => {
		if (memoryWatch) clearInterval(memoryWatch);
		memoryWatch = null;
	};

	const detachWorker = (target: Worker): boolean => {
		if (worker !== target) return false;
		worker = null;
		clearIdle();
		stopMemoryWatch();
		return true;
	};

	const discardWorker = (target: Worker): void => {
		if (detachWorker(target)) void target.terminate();
	};

	const releaseSourceReader = (target: Worker): void => {
		if (!detachWorker(target)) return;
		closingReaders.add(target);
		target.once("exit", () => closingReaders.delete(target));
		target.once("message", () => void target.terminate());
		target.postMessage({ kind: "cancel" });
	};

	const finish = (job: ComputeJob): void => {
		job.attached?.off("message", job.onMessage);
		job.attached = null;
		job.detach();
		if (active === job) {
			active = null;
			stopMemoryWatch();
		}
	};

	const workerFailed = (target: Worker, error: unknown): void => {
		if (worker !== target) return;
		discardWorker(target);
		const failed = active;
		if (failed) {
			finish(failed);
			failed.reject(error);
		}
		pump();
	};

	const activeWorker = (): Worker => {
		clearIdle();
		if (worker) return worker;
		const created = new Worker(workerUrl(), {
			resourceLimits: { maxOldGenerationSizeMb: Math.max(16, Math.floor(memoryLimitBytes / MEBIBYTE)) },
		});
		created.unref();
		created.on("error", (error: Error) => workerFailed(created, error));
		created.on("exit", (code: number) =>
			workerFailed(created, new Error(`Content compute worker exited with code ${code}`)),
		);
		worker = created;
		return created;
	};

	const watchMemory = (target: Worker, limit: number): void => {
		stopMemoryWatch();
		const baseline = process.memoryUsage.rss();
		memoryWatch = setInterval(() => {
			if (process.memoryUsage.rss() - baseline > limit) workerFailed(target, new ContentComputeMemoryError(limit));
		}, MEMORY_SAMPLE_MS);
		memoryWatch.unref();
	};

	const scheduleIdle = (): void => {
		const target = worker;
		if (!target || active || queue.length > 0 || idleTimer) return;
		idleTimer = setTimeout(() => {
			idleTimer = null;
			if (!active && queue.length === 0) discardWorker(target);
		}, IDLE_TERMINATE_MS);
		idleTimer.unref();
	};

	const pump = (): void => {
		if (active) return;
		const job = queue.shift();
		if (!job) {
			scheduleIdle();
			return;
		}
		active = job;
		const target = activeWorker();
		job.attached = target;
		target.on("message", job.onMessage);
		watchMemory(
			target,
			job.request.op === "plan-turn-snapshot" || job.request.op === "convert-turns"
				? Math.min(memoryLimitBytes, TURN_PLAN_MEMORY_LIMIT_BYTES)
				: memoryLimitBytes,
		);
		const token = `\u0000content-compute:${randomUUID()}:`;
		const outgoing: string[] = [];
		const holder = detachLargeStrings({ request: job.request }, token, outgoing);
		if (outgoing.length > 0) target.postMessage(stringFrame(job.id, outgoing));
		target.postMessage({ id: job.id, kind: "request", token, holder });
	};

	const cancel = (job: ComputeJob, reason: unknown): void => {
		if (active === job) {
			const target = job.attached;
			finish(job);
			if (target) (job.request.op === "source" ? releaseSourceReader : discardWorker)(target);
			job.reject(reason);
			pump();
			return;
		}
		const index = queue.indexOf(job);
		if (index < 0) return;
		queue.splice(index, 1);
		job.detach();
		job.reject(reason);
	};

	return {
		compute<Request extends ContentComputeRequest>(
			request: Request,
			signal?: AbortSignal,
			exchange?: TurnPlanExchange,
		): Promise<ContentComputeResult<Request>> {
			if (signal?.aborted) return Promise.reject(signal.reason);
			if (needsTurnPlanExchange(request) !== (exchange !== undefined))
				return Promise.reject(new TypeError("Turn snapshot planning requires an owner exchange"));
			if (contentComputeChars(request) <= CONTENT_COMPUTE_INLINE_CHARS) return runContentCompute(request);
			return new Promise<ContentComputeResult<Request>>((resolve, reject) => {
				const id = ++nextId;
				let strings: string[] = [];
				const onMessage = (reply: Reply<ContentComputeResult<Request>>) => {
					if (reply.id !== id || active !== job) return;
					if (reply.kind === "exchange") {
						const target = job.attached;
						if (!target) return;
						void (async () => {
							try {
								if (!exchange) throw new Error("Unexpected content worker owner exchange");
								const value = await exchange(reply.message);
								if (active === job) target.postMessage({ id, kind: "exchange-result", value });
							} catch (error) {
								if (active === job) workerFailed(target, error);
							}
						})();
						return;
					}
					if (reply.kind === "strings") {
						strings = stringFields(reply, reply.count);
						return;
					}
					finish(job);
					if (reply.kind === "error")
						reject(
							reply.refusal ? new ClientTranscriptRefusedError(reply.refusal, reply.error) : new Error(reply.error),
						);
					else {
						try {
							attachLargeStrings(reply.holder, reply.token, strings);
							resolve(reply.holder.result);
						} catch (error) {
							reject(error);
						}
					}
					pump();
				};
				const abort = () => cancel(job, signal?.reason ?? new DOMException("Content compute aborted", "AbortError"));
				const job: ComputeJob = {
					id,
					request,
					onMessage,
					reject,
					detach: () => signal?.removeEventListener("abort", abort),
					attached: null,
				};
				signal?.addEventListener("abort", abort, { once: true });
				queue.push(job);
				pump();
			});
		},
		async stop(): Promise<void> {
			const stopping = new DOMException("Content compute stopping", "AbortError");
			for (const job of [...(active ? [active] : []), ...queue.splice(0)]) {
				finish(job);
				job.reject(stopping);
			}
			const target = worker;
			if (target) discardWorker(target);
			await Promise.all([...(target ? [target] : []), ...closingReaders].map((ending) => ending.terminate()));
		},
	};
}

const fences = createContentComputeClient({
	memoryLimitBytes: Math.min(DEFAULT_MEMORY_LIMIT_BYTES, TURN_PLAN_MEMORY_LIMIT_BYTES),
});

export async function computeStoredFence(
	request: Extract<ContentComputeRequest, { op: "deletion-fence" }>,
	bytes: number,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
): Promise<void> {
	if (bytes > CONTENT_COMPUTE_INLINE_CHARS) await fences.compute(request, signal, exchange);
	else await (await import("./deletion-fence")).computeDeletionFence(request, exchange, signal);
}

const shared = createContentComputeClient({ memoryLimitBytes: DEFAULT_MEMORY_LIMIT_BYTES });

export function computeContent<Request extends ContentComputeRequest>(
	request: Request,
	signal?: AbortSignal,
	exchange?: TurnPlanExchange,
): Promise<ContentComputeResult<Request>> {
	return shared.compute(request, signal, exchange);
}

export async function stopContentCompute(): Promise<void> {
	await Promise.all([shared.stop(), fences.stop()]);
}
