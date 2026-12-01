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

let worker: Worker | null = null;
let nextId = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
const pending = new Map<number, (error: unknown) => void>();

function workerUrl(): string | URL {
	return (
		resolveEmbeddedWorkerPath("content-compute-worker") ??
		new URL(`./content-compute-worker.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url)
	);
}

function retire(target: Worker, error: unknown): void {
	if (worker !== target) return;
	worker = null;
	if (idleTimer) clearTimeout(idleTimer);
	idleTimer = null;
	const waiting = [...pending.values()];
	pending.clear();
	for (const reject of waiting) reject(error);
	void target.terminate();
}

function activeWorker(): Worker {
	if (idleTimer) clearTimeout(idleTimer);
	idleTimer = null;
	if (worker) return worker;
	const created = new Worker(workerUrl());
	created.unref();
	created.on("error", (error: Error) => retire(created, error));
	created.on("exit", (code: number) => retire(created, new Error(`Content compute worker exited with code ${code}`)));
	worker = created;
	return created;
}

function scheduleIdle(target: Worker): void {
	if (pending.size > 0 || worker !== target || idleTimer) return;
	idleTimer = setTimeout(() => retire(target, new Error("Content compute worker idle")), IDLE_TERMINATE_MS);
	idleTimer.unref();
}

export function computeContent<Request extends ContentComputeRequest>(
	request: Request,
	signal?: AbortSignal,
): Promise<ContentComputeResult<Request>> {
	if (signal?.aborted) return Promise.reject(signal.reason);
	if (contentComputeChars(request) <= CONTENT_COMPUTE_INLINE_CHARS) return runContentCompute(request);
	const target = activeWorker();
	const id = ++nextId;
	return new Promise<ContentComputeResult<Request>>((resolve, reject) => {
		let strings: string[] = [];
		const settle = () => {
			pending.delete(id);
			target.off("message", onMessage);
			signal?.removeEventListener("abort", abort);
		};
		const onMessage = (reply: Reply<ContentComputeResult<Request>>) => {
			if (reply.id !== id) return;
			if (reply.kind === "strings") {
				strings = stringFields(reply, reply.count);
				return;
			}
			settle();
			scheduleIdle(target);
			if (reply.kind === "error") {
				reject(new Error(reply.error));
				return;
			}
			try {
				attachLargeStrings(reply.holder, reply.token, strings);
				resolve(reply.holder.result);
			} catch (error) {
				reject(error);
			}
		};
		const abort = () => {
			if (!pending.has(id)) return;
			settle();
			reject(signal?.reason ?? new DOMException("Content compute aborted", "AbortError"));
			retire(target, new DOMException("Content compute worker cancelled", "AbortError"));
		};
		pending.set(id, (error) => {
			settle();
			reject(error);
		});
		target.on("message", onMessage);
		signal?.addEventListener("abort", abort, { once: true });
		const token = `\u0000content-compute:${randomUUID()}:`;
		const outgoing: string[] = [];
		const holder = detachLargeStrings({ request }, token, outgoing);
		if (outgoing.length > 0) target.postMessage(stringFrame(id, outgoing));
		target.postMessage({ id, kind: "request", token, holder });
	});
}

export async function stopContentCompute(): Promise<void> {
	const active = worker;
	if (!active) return;
	retire(active, new DOMException("Content compute stopping", "AbortError"));
	await active.terminate();
}
