import { createHash, type Hash } from "node:crypto";
import { attempt, TranscriptSkillParser } from "@signet/core";
import {
	CLIENT_TRANSCRIPT_MAX_BYTES,
	CLIENT_TRANSCRIPT_MAX_CONVERSATION_BYTES,
	CLIENT_TRANSCRIPT_MAX_LINE_BYTES,
	oversizedTranscript,
	withClientTranscriptChunks,
} from "../capture/client-file";
import { FenceStripper, type TextStage } from "../store/canonical-stream";
import { isTranscriptRecord, recordEvidenceTurns, type EvidenceTurn } from "../store/evidence-turns";
import { codexTranscriptLine, mayBeJsonValue, normalizeJsonConversationRecord } from "../store/normalization";
import type { TranscriptSourceRead } from "./compute";

const TEXT_BLOCK_CHARS = 16 * 1024;

class SourceLines {
	private buffer = Buffer.alloc(0);
	private length = 0;

	constructor(private readonly line: (text: string, lf: boolean) => void) {}

	write(chunk: Buffer): void {
		for (let offset = 0; offset < chunk.length; ) {
			const lf = chunk.indexOf(10, offset);
			const end = lf < 0 ? chunk.length : lf;
			const segment = chunk.subarray(offset, end);
			const length = this.length + segment.length;
			if (length > CLIENT_TRANSCRIPT_MAX_LINE_BYTES + 1) throw oversizedTranscript("line");
			if (lf >= 0 && this.length === 0) this.emit(segment, true);
			else {
				if (length > this.buffer.length) {
					const grown = Buffer.allocUnsafe(
						Math.min(CLIENT_TRANSCRIPT_MAX_LINE_BYTES + 1, Math.max(length, this.buffer.length * 2)),
					);
					this.buffer.copy(grown, 0, 0, this.length);
					this.buffer = grown;
				}
				segment.copy(this.buffer, this.length);
				this.length = length;
				if (lf >= 0) {
					this.emit(this.buffer.subarray(0, this.length), true);
					this.length = 0;
				}
			}
			if (lf < 0) return;
			offset = lf + 1;
		}
	}

	end(): void {
		if (this.length > 0) this.emit(this.buffer.subarray(0, this.length), false);
	}

	private emit(bytes: Buffer, lf: boolean): void {
		const cr = lf && bytes[bytes.length - 1] === 13;
		if (bytes.length - Number(cr) > CLIENT_TRANSCRIPT_MAX_LINE_BYTES) throw oversizedTranscript("line");
		this.line(bytes.toString("utf8"), lf);
	}
}

function highSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

class TextHash {
	private pending = "";
	constructor(private readonly hash: Hash = createHash("sha256")) {}

	write(text: string): void {
		if (!text) return;
		const value = this.pending + text;
		this.pending = highSurrogate(value.charCodeAt(value.length - 1)) ? value.slice(-1) : "";
		this.hash.update(this.pending ? value.slice(0, -1) : value);
	}

	clone(): TextHash {
		const copy = new TextHash(this.hash.copy());
		copy.pending = this.pending;
		return copy;
	}

	digest(): string {
		return this.hash.update(this.pending).digest("hex");
	}
}

class BoundedText {
	private parts: string[] = [];
	private pending = "";
	private bytes = 0;
	private high = false;

	constructor(private readonly limit: number) {}

	write(text: string, cost?: number): void {
		if (!text || this.bytes > this.limit) return;
		const low = text.charCodeAt(0);
		this.bytes += cost ?? Buffer.byteLength(text) - (this.high && low >= 0xdc00 && low <= 0xdfff ? 2 : 0);
		this.high = highSurrogate(text.charCodeAt(text.length - 1));
		if (this.bytes > this.limit) {
			this.parts = [];
			this.pending = "";
			return;
		}
		this.pending += text;
		if (this.pending.length >= TEXT_BLOCK_CHARS) {
			this.parts.push(this.pending);
			this.pending = "";
		}
	}

	get empty(): boolean {
		return this.bytes === 0;
	}

	clone(): BoundedText {
		const copy = new BoundedText(this.limit);
		copy.parts = this.parts.slice();
		copy.pending = this.pending;
		copy.bytes = this.bytes;
		copy.high = this.high;
		return copy;
	}

	value(): string | null {
		if (this.bytes > this.limit) return null;
		return this.parts.join("") + this.pending;
	}
}

class SnapshotSink implements TextStage {
	constructor(
		private readonly text: BoundedText,
		private readonly save: (value: string | null) => void,
	) {}
	write(text: string): void {
		this.text.write(text);
	}
	end(): void {
		this.save(this.text.value());
	}
	clone(): SnapshotSink {
		return new SnapshotSink(this.text.clone(), this.save);
	}
	emitted(): boolean {
		return false;
	}
	extendsPrefix(): boolean {
		return false;
	}
}

class NormalizedSink implements TextStage {
	private seen = false;
	private empty = true;
	constructor(
		private readonly next: TextStage,
		private readonly hash: TextHash,
		private readonly save: (empty: boolean, sha256: string | null) => void,
	) {}
	write(text: string): void {
		if (!text) return;
		this.seen = true;
		this.empty = this.empty && !/\S/.test(text);
		this.hash.write(text);
		this.next.write(text);
	}
	end(): void {
		this.save(this.empty, this.seen ? this.hash.digest() : null);
		this.next.end();
	}
	clone(): NormalizedSink {
		const copy = new NormalizedSink(this.next.clone(), this.hash.clone(), this.save);
		copy.seen = this.seen;
		copy.empty = this.empty;
		return copy;
	}
	emitted(): boolean {
		return this.seen;
	}
	extendsPrefix(): boolean {
		return false;
	}
}

class Conversation {
	private first = true;
	private readonly stage: TextStage;
	private snapshot: string | null = "";
	private empty = true;
	private sha256: string | null = null;

	constructor(strips: number, limit: number) {
		let stage: TextStage = new NormalizedSink(
			FenceStripper.create(
				new SnapshotSink(new BoundedText(limit), (snapshot) => {
					this.snapshot = snapshot;
				}),
			),
			new TextHash(),
			(empty, sha256) => {
				this.empty = empty;
				this.sha256 = sha256;
			},
		);
		for (let index = 0; index < strips; index++) stage = FenceStripper.create(stage);
		this.stage = stage;
	}

	line(text: string): void {
		this.stage.write(this.first ? text : `\n${text}`);
		this.first = false;
	}

	write(text: string): void {
		this.stage.write(text);
	}

	finish(): this {
		this.stage.end();
		return this;
	}

	get emitted(): boolean {
		return this.sha256 !== null;
	}

	result(): { snapshot: string; empty: boolean; sha256: string | null } {
		if (this.snapshot === null) throw oversizedTranscript("conversation");
		return { snapshot: this.snapshot, empty: this.empty, sha256: this.sha256 };
	}
}

export async function readTranscriptSource(
	path: string,
	agentsDir: readonly string[],
	harness: string,
	{
		toolOutput,
		conversationBytes = CLIENT_TRANSCRIPT_MAX_CONVERSATION_BYTES,
		...options
	}: {
		readonly chunkBytes?: number;
		readonly conversationBytes?: number;
		readonly signal?: AbortSignal;
		readonly toolOutput?: boolean;
	} = {},
): Promise<TranscriptSourceRead> {
	return withClientTranscriptChunks(
		path,
		{ agentsDir },
		async (file, read) => {
			const generic = new Conversation(2, conversationBytes);
			const codex = harness.trim().toLowerCase() === "codex" ? new Conversation(2, conversationBytes) : null;
			const evidence = new BoundedText(conversationBytes);
			const retainEvidence = (turn: EvidenceTurn): void => {
				const labelBytes = turn.role === "user" ? 6 : turn.role === "assistant" ? 11 : 0;
				const separatorBytes = evidence.empty ? 0 : 1;
				evidence.write(
					`${JSON.stringify([turn.role, turn.timestamp ?? null, turn.content, ...(turn.digestWithToolOutput ? [turn.digestWithToolOutput] : [])])}\n`,
					Buffer.byteLength(turn.content) + (turn.digestWithToolOutput?.length ?? 0) + labelBytes + separatorBytes,
				);
			};
			let skills = file.sizeBytes <= CLIENT_TRANSCRIPT_MAX_BYTES ? new TranscriptSkillParser() : null;
			let nonBlank = 0;
			let objects = 0;
			let values = 0;
			const lines = new SourceLines((raw) => {
				const trimmed = raw.trim();
				if (!trimmed) return;
				nonBlank++;
				const value = mayBeJsonValue(trimmed) ? attempt((): unknown => JSON.parse(trimmed)) : undefined;
				if (value === undefined) return;
				values++;
				const start = raw.length - raw.trimStart().length;
				const rawJson = /^[\t\r ]*$/.test(raw.slice(0, start)) && /^[\t\r ]*$/.test(raw.slice(start + trimmed.length));
				if (rawJson) skills?.add(value);
				if (isTranscriptRecord(value)) {
					objects++;
					const line = normalizeJsonConversationRecord(value, toolOutput);
					const codexLine = codex ? codexTranscriptLine(value) : null;
					if (line) generic.line(line);
					if (codexLine !== null) codex?.line(codexLine);
					if (rawJson) {
						for (const turn of recordEvidenceTurns(value, codexLine, line)) retainEvidence(turn);
					}
				} else if (rawJson && Array.isArray(value)) {
					for (const record of value) {
						if (!isTranscriptRecord(record)) continue;
						for (const turn of recordEvidenceTurns(
							record,
							codex ? codexTranscriptLine(record) : null,
							normalizeJsonConversationRecord(record, toolOutput),
						))
							retainEvidence(turn);
					}
				}
			});
			const hash = createHash("sha256");
			let seenBytes = 0;
			const stamp = await read((chunk) => {
				hash.update(chunk);
				seenBytes += chunk.length;
				if (seenBytes > CLIENT_TRANSCRIPT_MAX_BYTES) skills = null;
				lines.write(chunk);
			});
			lines.end();
			const sha256 = hash.digest("hex");
			const threshold = Math.ceil(nonBlank * 0.6);
			const format = nonBlank === 0 ? "normalized" : values >= threshold ? "jsonl" : "markdown";
			const codexResult = codex?.finish();
			const candidate = codexResult?.emitted ? codexResult : objects >= threshold ? generic.finish() : null;
			let result = candidate?.result();
			let rawDigest = sha256;
			if (!result || (result.sha256 === null && stamp.sizeBytes > 0)) {
				const raw = result ? null : new Conversation(1, conversationBytes);
				const decoded = new TextHash();
				const rawLines = new SourceLines((line, lf) => {
					decoded.write(line);
					raw?.write(line);
					if (lf) {
						decoded.write("\n");
						raw?.write("\n");
					}
				});
				const reread = createHash("sha256");
				await read((chunk) => {
					reread.update(chunk);
					rawLines.write(chunk);
				});
				rawLines.end();
				if (reread.digest("hex") !== sha256)
					throw new Error(`transcript source changed while reading: ${file.realPath}`);
				rawDigest = decoded.digest();
				if (raw) result = raw.finish().result();
			}
			if (!result) throw new Error("Missing normalized transcript");
			return {
				snapshot: result.snapshot,
				empty: result.empty,
				sha256: result.sha256 ?? rawDigest,
				sourceFormat: format,
				links: file.links,
				fingerprint: { path: file.realPath, sha256, ...stamp },
				evidence: evidence.value(),
				skills: skills
					? { status: "parsed", ...skills.finish() }
					: { status: "skipped", reason: "oversized", size: stamp.sizeBytes },
			};
		},
		options,
	);
}
