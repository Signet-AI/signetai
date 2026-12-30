import { createHash, type Hash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { attempt } from "@signet/core";
import { codexTranscriptLine, normalizeJsonConversationRecord } from "./normalization";

export interface CanonicalTranscriptFingerprint {
	readonly sha256: string;
	readonly units: number;
}

export interface TextStage {
	write(text: string): void;
	end(): void;
	clone(): TextStage;
	emitted(): boolean;
	extendsPrefix(): boolean;
}

type TurnRole = "user" | "assistant" | "unknown";
const TURN_OPEN: Readonly<Record<TurnRole, string>> = { user: "\ue000U", assistant: "\ue000A", unknown: "\ue000?" };
const TURN_END = "\ue001";
const ESCAPED = /[\ue000-\ue002]/g;
const ROLE_WORDS = { u: ["user", "user"], h: ["human", "user"], a: ["assistant", "assistant"] } as const;
const LINE_TERMINATOR = /[\r\u2028\u2029]/;
const WHITESPACE = /\s/;
const FENCE_WHITESPACE = /[ \t\r\n]*/y;
const FENCE_NAMES = ["signet-memory-context", "signet-memory", "memory-context"] as const;
const FENCE_CANDIDATE = /<\\?[ \t\r\n]*(?:\/[ \t\r\n]*)?([a-z-]*)/iy;
const SPECULATION_CHARS = 4096;
export const SNAPSHOT_RECORD_MAX_CHARS = 32 * 1024 * 1024;

export class TranscriptRecordTooLargeError extends Error {
	readonly code = "transcript_record_too_large";
	constructor() {
		super(`Transcript record exceeds ${SNAPSHOT_RECORD_MAX_CHARS} characters`);
	}
}

class PrefixHash {
	private constructor(
		private readonly hash: Hash,
		private units: number,
		private readonly cut: number | null,
		private captured: string | null,
	) {}
	static create(cut: number | null): PrefixHash {
		const prefix = new PrefixHash(createHash("sha256"), 0, cut, null);
		if (cut === 0) prefix.captured = prefix.hash.copy().digest("hex");
		return prefix;
	}
	update(text: string): void {
		if (!text) return;
		if (this.cut !== null && this.captured !== null) {
			this.units += text.length;
			return;
		}
		if (this.cut !== null && this.units + text.length >= this.cut) {
			const head = this.cut - this.units;
			this.hash.update(text.slice(0, head), "utf16le");
			this.captured = this.hash.copy().digest("hex");
		} else this.hash.update(text, "utf16le");
		this.units += text.length;
	}
	clone(): PrefixHash {
		return new PrefixHash(this.hash.copy(), this.units, this.cut, this.captured);
	}
	fingerprint(): CanonicalTranscriptFingerprint {
		return { sha256: this.hash.copy().digest("hex"), units: this.units };
	}
	prefixDigest(): string | null {
		return this.captured;
	}
}

interface TurnBranch {
	readonly sink: PrefixHash;
	open: boolean;
	role: TurnRole;
}

interface MatchBranch {
	sink: PrefixHash | null;
	open: boolean;
	role: TurnRole;
	phase: "word" | "gap" | "content" | "dead";
	word: string;
	index: number;
	first: boolean;
	readonly previousOpen: boolean;
}

function cloneBranch<T extends TurnBranch>(branch: T): T {
	return { ...branch, sink: branch.sink.clone() };
}

function cloneMatch(branch: MatchBranch): MatchBranch {
	return { ...branch, sink: branch.sink?.clone() ?? null };
}

function emitContent(branch: TurnBranch, text: string): void {
	emitInto(branch.sink, branch, text);
}

function emitInto(sink: PrefixHash, state: { open: boolean; readonly role: TurnRole }, text: string): void {
	if (!text) return;
	if (!state.open) {
		sink.update(TURN_OPEN[state.role]);
		state.open = true;
	}
	sink.update(text.replace(ESCAPED, (character) => `\ue002${character}`));
}

class TurnHasher implements TextStage {
	private constructor(
		private committed: TurnBranch,
		private hasTurn: boolean,
		private pendingCr: boolean,
		private unmatched: TurnBranch | null,
		private matched: MatchBranch | null,
		private readonly expected: CanonicalTranscriptFingerprint | null,
	) {}
	static create(expected: CanonicalTranscriptFingerprint | null): TurnHasher {
		return new TurnHasher(
			{ sink: PrefixHash.create(expected?.units ?? null), open: false, role: "unknown" },
			false,
			false,
			null,
			null,
			expected,
		);
	}
	clone(): TurnHasher {
		return new TurnHasher(
			cloneBranch(this.committed),
			this.hasTurn,
			this.pendingCr,
			this.unmatched ? cloneBranch(this.unmatched) : null,
			this.matched ? cloneMatch(this.matched) : null,
			this.expected,
		);
	}
	write(input: string): void {
		let text = this.pendingCr ? `\r${input}` : input;
		this.pendingCr = text.endsWith("\r");
		if (this.pendingCr) text = text.slice(0, -1);
		text = text.replace(/\r\n?/g, "\n");
		for (let position = 0; position < text.length; ) {
			const newline = text.indexOf("\n", position);
			const stop = newline < 0 ? text.length : newline;
			if (stop > position) this.feedLine(text.slice(position, stop));
			if (newline < 0) break;
			this.endLine();
			position = newline + 1;
		}
	}
	end(): void {
		if (this.pendingCr) {
			this.pendingCr = false;
			this.endLine();
		}
		if (this.unmatched) this.finishLine();
		if (this.committed.open) this.committed.sink.update(TURN_END);
	}
	emitted(): boolean {
		return this.committed.sink.fingerprint().units > 0;
	}
	extendsPrefix(): boolean {
		const expected = this.expected;
		if (!expected) return false;
		return this.committed.sink.prefixDigest() === expected.sha256;
	}
	fingerprint(): CanonicalTranscriptFingerprint {
		return this.committed.sink.fingerprint();
	}
	private feedLine(segment: string): void {
		if (!this.unmatched) {
			const first = segment.charAt(0);
			const lead = first.charCodeAt(0) < 128 ? first.toLowerCase() : first;
			const roleLine = lead === "u" || lead === "h" || lead === "a";
			const unmatched = roleLine ? cloneBranch(this.committed) : { ...this.committed };
			if (this.hasTurn) emitContent(unmatched, "\n");
			else {
				unmatched.open = false;
				unmatched.role = "unknown";
			}
			this.unmatched = unmatched;
			this.matched = roleLine
				? {
						sink: null,
						open: this.committed.open,
						role: this.committed.role,
						phase: "word",
						word: "",
						index: 0,
						first: true,
						previousOpen: this.committed.open,
					}
				: null;
		}
		emitContent(this.unmatched, segment);
		const matched = this.matched;
		if (!matched) return;
		let position = 0;
		while (position < segment.length && matched.phase !== "content" && matched.phase !== "dead") {
			const character = segment.charAt(position);
			const lower = character.charCodeAt(0) < 128 ? character.toLowerCase() : character;
			if (matched.phase === "word") {
				if (matched.index === 0) {
					const word = lower === "u" || lower === "h" || lower === "a" ? ROLE_WORDS[lower] : null;
					if (!word) matched.phase = "dead";
					else {
						matched.word = word[0];
						matched.role = word[1];
						matched.index = 1;
					}
				} else if (matched.word.charAt(matched.index) === lower) matched.index += 1;
				else matched.phase = "dead";
				if (matched.phase === "word" && matched.index === matched.word.length) matched.phase = "gap";
			} else if (character === ":") {
				matched.phase = "content";
				matched.sink = this.committed.sink.clone();
				if (matched.previousOpen) matched.sink.update(TURN_END);
				matched.open = false;
			} else if (!WHITESPACE.test(character)) matched.phase = "dead";
			position += 1;
		}
		if (matched.phase === "dead") {
			this.matched = null;
			return;
		}
		if (matched.phase !== "content" || position >= segment.length) return;
		let content = segment.slice(position);
		if (LINE_TERMINATOR.test(content)) {
			this.matched = null;
			return;
		}
		if (matched.first) {
			matched.first = false;
			if (content.startsWith(" ")) content = content.slice(1);
		}
		if (matched.sink) emitInto(matched.sink, matched, content);
	}
	private endLine(): void {
		if (!this.unmatched) {
			if (this.hasTurn) emitContent(this.committed, "\n");
			return;
		}
		this.finishLine();
	}
	private finishLine(): void {
		const matched = this.matched;
		if (matched?.phase === "content" && matched.sink)
			this.committed = { sink: matched.sink, open: matched.open, role: matched.role };
		else if (this.unmatched)
			this.committed = { sink: this.unmatched.sink, open: this.unmatched.open, role: this.unmatched.role };
		this.hasTurn = true;
		this.unmatched = null;
		this.matched = null;
	}
}

function nextFenceCandidate(text: string, from: number): number {
	for (let lt = text.indexOf("<", from); lt >= 0; lt = text.indexOf("<", FENCE_CANDIDATE.lastIndex)) {
		FENCE_CANDIDATE.lastIndex = lt;
		const name = FENCE_CANDIDATE.exec(text)?.[1]?.toLowerCase();
		if (FENCE_CANDIDATE.lastIndex === text.length || FENCE_NAMES.some((fence) => fence === name)) return lt;
	}
	return -1;
}

type FenceState =
	| { readonly kind: "text" }
	| { readonly kind: "lt" }
	| { readonly kind: "gap"; readonly close: boolean; readonly slashAllowed: boolean }
	| { readonly kind: "name"; readonly close: boolean; readonly name: string }
	| { readonly kind: "boundary" }
	| { readonly kind: "closeEnd" }
	| { readonly kind: "body"; readonly quote: string | null };

export class FenceStripper implements TextStage {
	private constructor(
		private next: TextStage,
		private depth: number,
		private state: FenceState,
		private pending: string,
		private speculative: TextStage | null,
	) {}
	static create(next: TextStage): FenceStripper {
		return new FenceStripper(next, 0, { kind: "text" }, "", null);
	}
	clone(): FenceStripper {
		return new FenceStripper(
			this.next.clone(),
			this.depth,
			this.state,
			this.pending,
			this.speculative?.clone() ?? null,
		);
	}
	emitted(): boolean {
		return this.next.emitted();
	}
	extendsPrefix(): boolean {
		return this.next.extendsPrefix();
	}
	write(text: string): void {
		let position = 0;
		while (position < text.length) {
			const state = this.state;
			if (state.kind === "text") {
				const lt = nextFenceCandidate(text, position);
				const stop = lt < 0 ? text.length : lt;
				if (this.depth === 0 && stop > position) this.next.write(text.slice(position, stop));
				if (lt < 0) return;
				this.state = { kind: "lt" };
				this.hold("<");
				position = lt + 1;
				continue;
			}
			if (state.kind === "body") {
				position = this.scanBody(text, position, state.quote);
				continue;
			}
			if (state.kind === "gap" || state.kind === "closeEnd") {
				FENCE_WHITESPACE.lastIndex = position;
				FENCE_WHITESPACE.test(text);
				const end = FENCE_WHITESPACE.lastIndex;
				if (end > position) {
					this.hold(text.slice(position, end));
					position = end;
					continue;
				}
			}
			const character = text.charAt(position);
			if (this.step(character)) position += 1;
		}
	}
	end(): void {
		const state = this.state;
		const fence =
			state.kind === "body" ||
			state.kind === "closeEnd" ||
			(state.kind === "name" && state.close && FENCE_NAMES.some((candidate) => candidate === state.name));
		if (state.kind !== "text") {
			if (fence) this.dropCandidate();
			else this.releaseCandidate();
		}
		this.next.end();
	}
	private step(character: string): boolean {
		const state = this.state;
		const lower = character.charCodeAt(0) < 128 ? character.toLowerCase() : character;
		switch (state.kind) {
			case "lt":
				if (character === "\\") {
					this.state = { kind: "gap", close: false, slashAllowed: true };
					this.hold(character);
					return true;
				}
				this.state = { kind: "gap", close: false, slashAllowed: true };
				return false;
			case "gap":
				if (state.slashAllowed && character === "/") {
					this.state = { kind: "gap", close: true, slashAllowed: false };
					this.hold(character);
					return true;
				}
				this.state = { kind: "name", close: state.close, name: "" };
				return false;
			case "name": {
				const name = state.name + lower;
				if (FENCE_NAMES.some((candidate) => candidate.startsWith(name))) {
					this.state = { kind: "name", close: state.close, name };
					this.hold(character);
					return true;
				}
				if (!FENCE_NAMES.some((candidate) => candidate === state.name)) return this.reject();
				this.state = state.close ? { kind: "closeEnd" } : { kind: "boundary" };
				return false;
			}
			case "boundary":
				if (character === ">") {
					this.openFence();
					return true;
				}
				if (character === "/" || character === " " || character === "\t" || character === "\r" || character === "\n") {
					this.dropCandidate();
					this.state = { kind: "body", quote: null };
					return true;
				}
				return this.reject();
			case "closeEnd":
				if (character === ">") {
					this.dropCandidate();
					if (this.depth > 0) this.depth -= 1;
					this.state = { kind: "text" };
					return true;
				}
				return this.reject();
			default:
				return true;
		}
	}
	private scanBody(text: string, start: number, quote: string | null): number {
		let current = quote;
		for (let position = start; position < text.length; position++) {
			const character = text.charAt(position);
			if (current) {
				if (character === current) current = null;
			} else if (character === '"' || character === "'") current = character;
			else if (character === ">") {
				this.openFence();
				return position + 1;
			}
		}
		this.state = { kind: "body", quote: current };
		return text.length;
	}
	private openFence(): void {
		this.dropCandidate();
		this.depth += 1;
		this.state = { kind: "text" };
	}
	private reject(): false {
		this.releaseCandidate();
		this.state = { kind: "text" };
		return false;
	}
	private hold(text: string): void {
		if (this.depth > 0) return;
		if (this.speculative) {
			this.speculative.write(text);
			return;
		}
		this.pending += text;
		if (this.pending.length > SPECULATION_CHARS) {
			this.speculative = this.next.clone();
			this.speculative.write(this.pending);
			this.pending = "";
		}
	}
	private releaseCandidate(): void {
		if (this.speculative) this.next = this.speculative;
		else if (this.depth === 0 && this.pending) this.next.write(this.pending);
		this.speculative = null;
		this.pending = "";
	}
	private dropCandidate(): void {
		this.speculative = null;
		this.pending = "";
	}
}

class EmissionTap implements TextStage {
	private constructor(
		private readonly next: TextStage,
		private seen: boolean,
	) {}
	static create(next: TextStage): EmissionTap {
		return new EmissionTap(next, false);
	}
	write(text: string): void {
		if (text) this.seen = true;
		this.next.write(text);
	}
	end(): void {
		this.next.end();
	}
	clone(): EmissionTap {
		return new EmissionTap(this.next.clone(), this.seen);
	}
	emitted(): boolean {
		return this.seen;
	}
	extendsPrefix(): boolean {
		return this.next.extendsPrefix();
	}
}

class JoinedLines {
	private first = true;
	constructor(private readonly next: TextStage) {}
	line(text: string): void {
		this.next.write(this.first ? text : `\n${text}`);
		this.first = false;
	}
}

function strips(count: number, next: TextStage): TextStage {
	let stage = next;
	for (let index = 0; index < count; index++) stage = FenceStripper.create(stage);
	return stage;
}

export class SnapshotCanonicalComparison {
	private readonly decoder = new StringDecoder("utf8");
	private readonly raw: TextStage;
	private readonly generic: TextStage;
	private readonly genericLines: JoinedLines;
	private readonly withToolOutput: TextStage;
	private readonly toolOutputLines: JoinedLines;
	private readonly codex: TextStage | null;
	private readonly codexTap: EmissionTap | null;
	private readonly codexLines: JoinedLines | null;
	private line = "";
	private lineState: "blank" | "json" | "text" = "blank";
	private lines = 0;
	private parsed = 0;

	constructor(harness: string, stored: CanonicalTranscriptFingerprint) {
		this.raw = strips(2, TurnHasher.create(stored));
		this.generic = strips(3, TurnHasher.create(stored));
		this.genericLines = new JoinedLines(this.generic);
		this.withToolOutput = strips(3, TurnHasher.create(stored));
		this.toolOutputLines = new JoinedLines(this.withToolOutput);
		if (harness.trim().toLowerCase() === "codex") {
			this.codexTap = EmissionTap.create(strips(2, TurnHasher.create(stored)));
			this.codex = FenceStripper.create(this.codexTap);
			this.codexLines = new JoinedLines(this.codex);
		} else {
			this.codexTap = null;
			this.codex = null;
			this.codexLines = null;
		}
	}

	write(bytes: Uint8Array): void {
		this.text(this.decoder.write(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
	}

	end(): boolean {
		this.text(this.decoder.end());
		this.finishLine();
		this.raw.end();
		this.generic.end();
		this.withToolOutput.end();
		this.codex?.end();
		if (this.codex?.emitted()) return this.codex.extendsPrefix();
		if (this.parsed >= Math.ceil(this.lines * 0.6))
			return this.generic.extendsPrefix() || this.withToolOutput.extendsPrefix();
		return this.raw.extendsPrefix();
	}

	private text(text: string): void {
		if (!text) return;
		this.raw.write(text);
		for (let position = 0; position < text.length; ) {
			const newline = text.indexOf("\n", position);
			const stop = newline < 0 ? text.length : newline;
			this.segment(text, position, stop);
			if (newline < 0) return;
			this.finishLine();
			position = newline + 1;
		}
	}

	private segment(text: string, start: number, stop: number): void {
		if (start >= stop) return;
		if (this.lineState === "json") {
			if (this.line.length + stop - start > SNAPSHOT_RECORD_MAX_CHARS) throw new TranscriptRecordTooLargeError();
			this.line += text.slice(start, stop);
			return;
		}
		if (this.lineState === "text") return;
		const visible = /\S/g;
		visible.lastIndex = start;
		const match = visible.exec(text);
		if (!match || match.index >= stop) return;
		if (text.charAt(match.index) === "{") {
			if (stop - match.index > SNAPSHOT_RECORD_MAX_CHARS) throw new TranscriptRecordTooLargeError();
			this.lineState = "json";
			this.line = text.slice(match.index, stop);
		} else this.lineState = "text";
	}

	private finishLine(): void {
		if (this.lineState === "blank") return;
		this.lines += 1;
		if (this.lineState === "json") {
			const parsed = parseLine(this.line.trimEnd());
			if (parsed !== undefined) {
				if (isRecord(parsed)) {
					this.parsed += 1;
					const normalized = normalizeJsonConversationRecord(parsed);
					if (normalized) this.genericLines.line(normalized);
					const withToolOutput = normalizeJsonConversationRecord(parsed, true);
					if (withToolOutput) this.toolOutputLines.line(withToolOutput);
				}
				if (this.codexLines) {
					const codex = codexTranscriptLine(parsed);
					if (codex !== null) this.codexLines.line(codex);
				}
			}
		}
		this.line = "";
		this.lineState = "blank";
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLine(line: string): unknown {
	return attempt((): unknown => JSON.parse(line));
}

export class CanonicalTranscriptFingerprinter {
	private readonly decoder = new StringDecoder("utf8");
	private readonly turns = TurnHasher.create(null);
	write(bytes: Uint8Array): void {
		this.turns.write(this.decoder.write(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
	}
	end(): CanonicalTranscriptFingerprint {
		this.turns.write(this.decoder.end());
		this.turns.end();
		return this.turns.fingerprint();
	}
}
