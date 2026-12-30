import { createHash, type Hash } from "node:crypto";
import { attempt } from "@signet/core";
import { isTranscriptRecord, recordEvidenceTurns } from "../store/evidence-turns";
import { chainTranscriptRecord, transcriptPrefix, TRANSCRIPT_PREFIX_SEED } from "../store/jsonl";
import type { ContentComputeRequest, DeletionFenceStep, TurnPlanExchange } from "./compute";

export const FENCE_HASHES = 512;
export const FENCE_REWIND = 4096;
const LABELS = ["user", "human", "assistant"];
const LABELED_LINE = /^(User|Human|Assistant)\s*:(.*)$/i;
const LABEL_START = /^(User|Human|Assistant)\s*:/i;
const LINE_SEPARATOR = /[\u2028\u2029]/;

type Turn = { readonly role: string; readonly hash: Hash; empty: boolean };

function openTurn(role: string, content = ""): Turn {
	return { role, hash: createHash("sha256").update(content), empty: !content };
}

function mayBecomeLabel(head: string): boolean {
	const start = head.toLowerCase();
	return LABELS.some((label) =>
		start.length <= label.length
			? label.startsWith(start)
			: start.startsWith(label) && /^\s*:?$/.test(start.slice(label.length)),
	);
}

class TextTurns {
	private turn: Turn | undefined;
	private head = "";
	private streaming = false;
	private labeled: { readonly before: Turn | undefined; readonly turn: Turn } | undefined;

	constructor(private readonly emit: (role: string, digest: string) => void) {}

	add(chunk: string, ended: boolean): void {
		if (this.labeled) {
			this.labeled.turn.hash.update(chunk);
			if (chunk) this.labeled.turn.empty = false;
			if (LINE_SEPARATOR.test(chunk)) this.labeled = undefined;
		}
		if (this.streaming) this.turn?.hash.update(chunk);
		else this.head += chunk;
		if (ended) this.endLine();
		else if (!this.streaming && this.head && !mayBecomeLabel(this.head)) this.stream();
	}

	finish(): void {
		if (this.head || this.streaming) this.endLine();
		this.close(this.turn);
	}

	private stream(): void {
		const { head, turn } = this;
		const label = LABEL_START.exec(head);
		const rest = label && head.slice(label[0].length).replace(/^ /, "");
		if (label && rest !== null && !LINE_SEPARATOR.test(rest)) {
			const before = turn && { ...turn, hash: turn.hash.copy() };
			this.labeled = { before, turn: openTurn(roleOf(label[1]), rest) };
		}
		this.continue(head);
		this.head = "";
		this.streaming = true;
	}

	private continue(line: string): void {
		if (this.turn) {
			this.turn.hash.update(`\n${line}`);
			this.turn.empty = false;
		} else if (line) this.turn = openTurn("unknown", line);
	}

	private endLine(): void {
		const { labeled, head } = this;
		if (labeled) {
			this.close(labeled.before);
			this.turn = labeled.turn;
		} else if (!this.streaming) {
			const label = LABELED_LINE.exec(head);
			if (label) {
				this.close(this.turn);
				this.turn = openTurn(roleOf(label[1]), label[2]?.replace(/^ /, ""));
			} else this.continue(head);
		}
		this.labeled = undefined;
		this.streaming = false;
		this.head = "";
	}

	private close(turn: Turn | undefined): void {
		if (turn && !turn.empty) this.emit(turn.role, turn.hash.digest("hex"));
	}
}

function roleOf(label: string | undefined): string {
	return label?.toLowerCase() === "assistant" ? "assistant" : "user";
}

class RecordLines {
	private line: string[] = [];
	private state: "blank" | "record" | "text" = "blank";

	constructor(
		private readonly harness: string,
		private readonly emit: (turns: ReturnType<typeof recordEvidenceTurns>) => void,
	) {}

	add(chunk: string, ended: boolean): void {
		if (this.state === "blank") {
			const start = chunk.search(/[^ \t\r]/);
			if (start >= 0) this.state = chunk[start] === "{" || chunk[start] === "[" ? "record" : "text";
		}
		if (this.state === "record") this.line.push(chunk);
		if (!ended) return;
		if (this.state === "record") {
			const text = this.line.join("");
			const value = attempt((): unknown => JSON.parse(text));
			for (const record of Array.isArray(value) ? value : [value])
				if (isTranscriptRecord(record)) this.emit(recordEvidenceTurns(record, this.harness));
		}
		this.line = [];
		this.state = "blank";
	}
}

class FenceDiffers extends Error {}
class RecordsFound extends Error {}

export function createFenceReader(
	harness: string,
	mode: "text" | "records",
	emit: (role: string, digest: string | null, content: string) => void,
) {
	const text = new TextTurns((role, digest) => emit(role, digest, ""));
	const records = new RecordLines(harness, (turns) => {
		if (mode === "text" && turns.length) throw new RecordsFound();
		for (const { role, content } of turns) if (content) emit(role, null, content);
	});
	let held = "";
	return {
		add(chunk: string, last: boolean) {
			let value = held + chunk;
			held = "";
			if (!last && value.endsWith("\r")) {
				held = "\r";
				value = value.slice(0, -1);
			}
			const lines = value.split(/\r?\n/);
			for (const [i, line] of lines.entries()) {
				const ended = i < lines.length - 1;
				records.add(line, ended || last);
				if (mode === "records") continue;
				const parts = line.split("\r");
				for (const [j, part] of parts.entries()) text.add(part, ended || j < parts.length - 1);
			}
			if (last && mode === "text") text.finish();
		},
	};
}

export async function computeDeletionFence(
	{ harness, count, hash }: Extract<ContentComputeRequest, { op: "deletion-fence" }>,
	exchange: TurnPlanExchange,
	signal: AbortSignal,
): Promise<null> {
	let stored = { count, hash };
	const submit = (step: DeletionFenceStep) => {
		signal.throwIfAborted();
		return exchange({ kind: "fence", step });
	};

	async function run(mode: "text" | "records"): Promise<void> {
		let index = 0;
		let chain = TRANSCRIPT_PREFIX_SEED;
		const pending: string[] = [];
		const reader = createFenceReader(harness, mode, (role, digest, content) => {
			chain =
				digest === null ? transcriptPrefix([{ role, content }], chain) : chainTranscriptRecord(chain, role, digest);
			index++;
			if (index > stored.count) pending.push(chain);
			else if (index === stored.count && chain !== stored.hash) throw new FenceDiffers();
		});
		const flush = async (done: boolean) => {
			while (pending.length > FENCE_HASHES || (done && pending.length)) {
				const hashes = pending.splice(0, FENCE_HASHES);
				await submit({ count: stored.count, hashes, done: false });
				stored = { count: stored.count + hashes.length, hash: hashes.at(-1) ?? stored.hash };
			}
			if (done) await submit({ count: stored.count, hashes: [], done: true });
		};
		const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
		let cursor: Extract<DeletionFenceStep, { cursor: unknown }>["cursor"] = null;
		do {
			const page = await submit({ cursor });
			if (page?.action !== "page" || typeof page.cursor === "number")
				throw new Error("Expected a deleted transcript page");
			cursor = page.cursor;
			reader.add(decoder.decode(Buffer.from(page.bytes, "base64"), { stream: cursor !== null }), cursor === null);
			await flush(false);
		} while (cursor !== null);
		if (index < stored.count) throw new FenceDiffers();
		await flush(true);
	}

	let mode: "text" | "records" = "text";
	for (;;) {
		try {
			await run(mode);
			return null;
		} catch (error) {
			if (error instanceof RecordsFound) mode = "records";
			else if (error instanceof FenceDiffers && stored.count > 0) {
				while (stored.count > 0) {
					await submit({ rewind: stored.count });
					stored = { count: Math.max(0, stored.count - FENCE_REWIND), hash: TRANSCRIPT_PREFIX_SEED };
				}
			} else throw error;
		}
	}
}
