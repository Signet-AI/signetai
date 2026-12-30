import { parentPort } from "node:worker_threads";
import { buildExportTranscriptRecord, parseMessageArray, redactCredentials } from "@signet/core";
import { hasNonemptyMessage } from "../../transcripts/import/adapter";
import { IMPORTED_LABEL, LABEL } from "../../transcripts/store/turn-parts";
import type { ExportWorkerInput } from "./projection-worker-client";
type TranscriptInput = Extract<ExportWorkerInput, { format: "transcript" }>;

function importedMessages(text: Buffer, turns: TranscriptInput["turns"]) {
	return turns.map(({ role, start }, at) => {
		const end = (turns[at + 1]?.start ?? text.length + 1) - 1;
		const content = redactCredentials(text.toString("utf8", start + LABEL[role].length, end));
		if (role !== "unknown") return { role, content };
		const labeled = (["system", "tool"] as const).find((name) => content.startsWith(IMPORTED_LABEL[name]));
		return labeled ? { role: labeled, content: content.slice(IMPORTED_LABEL[labeled].length) } : { role, content };
	});
}

const port = parentPort;
if (!port) throw new Error("Export requires a worker thread");
port.on("message", (data: ExportWorkerInput) => {
	const text = Buffer.concat(data.parts);
	const content = redactCredentials(text.toString("utf8"));
	if (data.format === "authored") {
		port.postMessage(Buffer.from(JSON.stringify({ ...data.record, content }) + "\n", "utf8"));
		return;
	}
	const exact = data.turns.length > 0 && !(data.turns.length === 1 && parseMessageArray(content));
	const record = buildExportTranscriptRecord(
		{ ...data.record, content },
		exact ? importedMessages(text, data.turns) : undefined,
	);
	const messages = data.messagesOnly
		? record.messages.filter((message) => message.role === "user" || message.role === "assistant")
		: record.messages;
	const exported = {
		...record,
		authorUserId: data.record.speaker_user_id,
		speakerUserId: data.record.speaker_user_id,
		messages,
		message_count: messages.length,
	};
	port.postMessage({ line: hasNonemptyMessage(messages) ? JSON.stringify(exported) : null });
});
