import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import {
	CONTENT_COMPUTE_INLINE_CHARS,
	attachLargeStrings,
	contentComputeChars,
	detachLargeStrings,
	runContentCompute,
	stringFields,
	stringFrame,
	type ContentComputeRequest,
	type ContentComputeResult,
} from "./content-compute";
import { resolveEmbeddedWorkerPath } from "./native-runtime-assets";

const IDLE_TERMINATE_MS = 5_000;

type Reply<Value> =
	| ({ readonly id: number; readonly kind: "strings"; readonly count: number } & Readonly<Record<string, unknown>>)
	| { readonly id: number; readonly kind: "done"; readonly token: string; readonly holder: { result: Value } }
	| { readonly id: number; readonly kind: "error"; readonly error: string };

interface ComputeJob {
	readonly id: number;
	readonly request: ContentComputeRequest;
	readonly onMessage: (reply: Reply<never>) => void;
	readonly reject: (error: unknown) => void;
	readonly detach: () => void;
	attached: Worker | null;
}

let worker: Worker | null = null;
let active: ComputeJob | null = null;
let nextId = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
const queue: ComputeJob[] = [];

function workerUrl(): string | URL {
	return (
		resolveEmbeddedWorkerPath("content-compute-worker") ??
		new URL(`./content-compute-worker.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url)
	);
}

function clearIdle(): void {
	if (idleTimer) clearTimeout(idleTimer);
	idleTimer = null;
}

function discardWorker(target: Worker): void {
	if (worker !== target) return;
	worker = null;
	clearIdle();
	void target.terminate();
}

function finish(job: ComputeJob): void {
	job.attached?.off("message", job.onMessage);
	job.attached = null;
	job.detach();
	if (active === job) active = null;
}

function workerFailed(target: Worker, error: unknown): void {
	if (worker !== target) return;
	discardWorker(target);
	const failed = active;
	if (failed) {
		finish(failed);
		failed.reject(error);
	}
	pump();
}

function activeWorker(): Worker {
	clearIdle();
	if (worker) return worker;
	const created = new Worker(workerUrl());
	created.unref();
	created.on("error", (error: Error) => workerFailed(created, error));
	created.on("exit", (code: number) =>
		workerFailed(created, new Error(`Content compute worker exited with code ${code}`)),
	);
	worker = created;
	return created;
}

function scheduleIdle(): void {
	const target = worker;
	if (!target || active || queue.length > 0 || idleTimer) return;
	idleTimer = setTimeout(() => {
		idleTimer = null;
		if (!active && queue.length === 0) discardWorker(target);
	}, IDLE_TERMINATE_MS);
	idleTimer.unref();
}

function pump(): void {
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
	const token = `\u0000content-compute:${randomUUID()}:`;
	const outgoing: string[] = [];
	const holder = detachLargeStrings({ request: job.request }, token, outgoing);
	if (outgoing.length > 0) target.postMessage(stringFrame(job.id, outgoing));
	target.postMessage({ id: job.id, kind: "request", token, holder });
}

function cancel(job: ComputeJob, reason: unknown): void {
	if (active === job) {
		const target = job.attached;
		finish(job);
		if (target) discardWorker(target);
		job.reject(reason);
		pump();
		return;
	}
	const index = queue.indexOf(job);
	if (index < 0) return;
	queue.splice(index, 1);
	job.detach();
	job.reject(reason);
}

export function computeContent<Request extends ContentComputeRequest>(
	request: Request,
	signal?: AbortSignal,
): Promise<ContentComputeResult<Request>> {
	if (signal?.aborted) return Promise.reject(signal.reason);
	if (contentComputeChars(request) <= CONTENT_COMPUTE_INLINE_CHARS) return runContentCompute(request);
	return new Promise<ContentComputeResult<Request>>((resolve, reject) => {
		const id = ++nextId;
		let strings: string[] = [];
		const onMessage = (reply: Reply<ContentComputeResult<Request>>) => {
			if (reply.id !== id || active !== job) return;
			if (reply.kind === "strings") {
				strings = stringFields(reply, reply.count);
				return;
			}
			finish(job);
			if (reply.kind === "error") reject(new Error(reply.error));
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
}

export async function stopContentCompute(): Promise<void> {
	const stopping = new DOMException("Content compute stopping", "AbortError");
	for (const job of [...(active ? [active] : []), ...queue.splice(0)]) {
		finish(job);
		job.reject(stopping);
	}
	const target = worker;
	if (!target) return;
	discardWorker(target);
	await target.terminate();
}
