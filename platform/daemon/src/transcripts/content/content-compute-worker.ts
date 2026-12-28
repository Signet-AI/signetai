import { randomUUID } from "node:crypto";
import { parentPort } from "node:worker_threads";
import { ClientTranscriptRefusedError } from "../capture/client-file";
import {
	attachLargeStrings,
	detachLargeStrings,
	runContentCompute,
	stringFields,
	stringFrame,
	type ContentComputeRequest,
} from "./compute";

type Incoming =
	| ({ readonly id: number; readonly kind: "strings"; readonly count: number } & Readonly<Record<string, unknown>>)
	| {
			readonly id: number;
			readonly kind: "request";
			readonly token: string;
			readonly holder: { request: ContentComputeRequest };
	  }
	| { readonly kind: "cancel" };

const port = parentPort;
if (!port) throw new Error("Content compute requires a worker thread");
const received = new Map<number, string[]>();
const cancelled = new AbortController();

async function run(id: number, token: string, holder: { request: ContentComputeRequest }): Promise<void> {
	try {
		attachLargeStrings(holder, token, received.get(id) ?? []);
		received.delete(id);
		const value = await runContentCompute(holder.request, cancelled.signal);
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
	if (message.kind === "strings") {
		received.set(message.id, stringFields(message, message.count));
		return;
	}
	void run(message.id, message.token, message.holder);
});
