import { randomUUID } from "node:crypto";
import { parentPort } from "node:worker_threads";
import { ClientTranscriptRefusedError } from "../capture/client-file";
import {
	attachLargeStrings,
	detachLargeStrings,
	needsTurnPlanExchange,
	runContentCompute,
	stringFields,
	stringFrame,
	type ContentComputeRequest,
	type TurnPlanMessage,
	type TurnPlanExchange,
} from "./compute";

type Incoming =
	| ({ readonly id: number; readonly kind: "strings"; readonly count: number } & Readonly<Record<string, unknown>>)
	| {
			readonly id: number;
			readonly kind: "request";
			readonly token: string;
			readonly holder: { request: ContentComputeRequest };
	  }
	| { readonly kind: "exchange-result"; readonly id: number; readonly value: Awaited<ReturnType<TurnPlanExchange>> }
	| { readonly kind: "cancel" };

const port = parentPort;
if (!port) throw new Error("Content compute requires a worker thread");
const received = new Map<number, string[]>();
const cancelled = new AbortController();
const waiting = new Map<number, (value: Awaited<ReturnType<TurnPlanExchange>>) => void>();

function exchange(id: number, message: TurnPlanMessage): ReturnType<TurnPlanExchange> {
	return new Promise((resolve) => {
		waiting.set(id, resolve);
		port?.postMessage({ id, kind: "exchange", message });
	});
}

async function run(id: number, token: string, holder: { request: ContentComputeRequest }): Promise<void> {
	try {
		attachLargeStrings(holder, token, received.get(id) ?? []);
		received.delete(id);
		const request = holder.request;
		const turns: TurnPlanExchange = (message) => exchange(id, message);
		const value =
			request.op === "convert-turns"
				? await (await import("./turn-conversion")).computeTurnConversion(request, turns, cancelled.signal)
				: request.op === "deletion-fence"
					? await (await import("./deletion-fence")).computeDeletionFence(request, turns, cancelled.signal)
					: request.op === "compare-copy"
						? await (await import("./copy-comparison")).computeCopyRelation(request, turns, cancelled.signal)
						: needsTurnPlanExchange(request)
							? await (await import("./turn-plan")).computeTurnPlan(request, turns, cancelled.signal)
							: await runContentCompute(request, cancelled.signal);
		const strings: string[] = [];
		const replyToken = `\u0000content-compute:${randomUUID()}:`;
		const result = detachLargeStrings({ result: value }, replyToken, strings);
		if (strings.length > 0) port?.postMessage(stringFrame(id, strings));
		port?.postMessage(
			{ id, kind: "done", token: replyToken, holder: result },
			value instanceof Uint8Array && value.buffer instanceof ArrayBuffer ? [value.buffer] : [],
		);
	} catch (error) {
		received.delete(id);
		port?.postMessage({
			id,
			kind: "error",
			error: error instanceof Error ? error.message : String(error),
			refusal: error instanceof ClientTranscriptRefusedError ? error.code : undefined,
		});
	}
}

port.on("message", (message: Incoming) => {
	if (message.kind === "cancel") {
		cancelled.abort();
		return;
	}
	if (message.kind === "exchange-result") {
		const resolve = waiting.get(message.id);
		waiting.delete(message.id);
		resolve?.(message.value);
		return;
	}
	if (message.kind === "strings") {
		received.set(message.id, stringFields(message, message.count));
		return;
	}
	void run(message.id, message.token, message.holder);
});
