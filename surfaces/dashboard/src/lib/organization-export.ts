import { attemptAsync } from "@signet/core/attempt";
import { sessionFetch } from "./session";

const EXPORT_DEADLINE_MS = 130_000;

async function completed(file: Blob): Promise<boolean> {
	const reader = file.stream().getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const received = new Map([
		["memories", 0],
		["session_transcripts", 0],
		["memory_artifacts", 0],
	]);
	let buffer = "";
	let complete = false;
	for (;;) {
		const part = await reader.read();
		buffer += decoder.decode(part.value, { stream: !part.done });
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			if (complete) return false;
			const row: { kind: string; counts?: Record<string, number> } = JSON.parse(line);
			const count = received.get(row.kind);
			if (count !== undefined) received.set(row.kind, count + 1);
			else complete = row.kind === "complete" && [...received].every(([kind, rows]) => row.counts?.[kind] === rows);
			if (count === undefined && !complete) return false;
		}
		if (part.done) return complete && buffer === "";
	}
}

export async function downloadOrganizationExport(): Promise<string | null> {
	const received = await attemptAsync(async () => {
		const response = await sessionFetch("/api/org/export?all=1", { signal: AbortSignal.timeout(EXPORT_DEADLINE_MS) });
		return { status: response.status, file: await response.blob() };
	});
	if (received && received.status !== 200) return `Export failed (${received.status}).`;
	if (!received || !(await attemptAsync(() => completed(received.file))))
		return "The export stopped before it was complete, so nothing was saved. Try again, or export one person at a time from the CLI.";
	const url = URL.createObjectURL(received.file);
	const link = document.createElement("a");
	link.href = url;
	link.download = "signet-organization-export.ndjson";
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
	return null;
}
