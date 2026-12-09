import { existsSync } from "node:fs";
import { runTranscriptRecoveryScanWithStore, type TranscriptRecoveryScanOptions } from "./transcript-recovery-worker";
import { createRemoteRecoveryStore } from "./store-transport";

interface ChildInput {
	readonly basePath: string;
	readonly agentId: string;
	readonly options: Omit<TranscriptRecoveryScanOptions, "signal">;
}

function writeLine(stream: NodeJS.WriteStream, line: string): Promise<void> {
	return new Promise((resolve) => stream.write(`${line}\n`, () => resolve()));
}

async function main(): Promise<void> {
	if (process.env.SIGNET_DB_WRITES_BLOCKED === "1") {
		throw new Error("Transcript recovery child refused writable accessor because database writes are blocked");
	}
	const encoded = process.env.SIGNET_TRANSCRIPT_RECOVERY_INPUT;
	if (encoded === undefined) throw new Error("Transcript recovery child input is missing");
	const input = JSON.parse(encoded) as ChildInput;
	const remote = createRemoteRecoveryStore(process.stdin, process.stdout);
	try {
		const holdFile = process.env.SIGNET_TRANSCRIPT_RECOVERY_TEST_HOLD_FILE;
		while (holdFile !== undefined && existsSync(holdFile)) await new Promise((resolve) => setTimeout(resolve, 5));
		const result = await runTranscriptRecoveryScanWithStore(remote.store, input.options);
		await writeLine(process.stdout, JSON.stringify({ type: "result", result }));
	} finally {
		remote.close();
	}
}

void main().then(
	() => process.exit(0),
	async (error: unknown) => {
		await writeLine(process.stderr, error instanceof Error ? (error.stack ?? error.message) : String(error));
		process.exit(1);
	},
);
