import { attempt } from "@signet/core";

export const NAMES = ["agent_id", "session_key", "session_id", "source_sha256", "role"];
export const ABSENT = 0;
export const NULLISH = 1;
export const TEXT = 2;
export const OTHER = 3;
const MAX_TOKEN = 8192;

export interface Scan {
	root: number;
	depth: number;
	inString: boolean;
	escaped: boolean;
	mode: number;
	expectKey: boolean;
	field: number;
	pending: boolean;
	token: string;
	overflow: boolean;
	kinds: number[];
	texts: string[];
}

export function freshScan(): Scan {
	return {
		root: 0,
		depth: 0,
		inString: false,
		escaped: false,
		mode: 0,
		expectKey: false,
		field: -1,
		pending: false,
		token: "",
		overflow: false,
		kinds: NAMES.map(() => ABSENT),
		texts: NAMES.map(() => ""),
	};
}

export function resetScan(scan: Scan): void {
	scan.root = 0;
	scan.depth = 0;
	scan.inString = false;
	scan.escaped = false;
	scan.mode = 0;
	scan.expectKey = false;
	scan.field = -1;
	scan.pending = false;
	scan.token = "";
	scan.overflow = false;
	scan.kinds.fill(ABSENT);
	scan.texts.fill("");
}

function settle(scan: Scan): void {
	const parsed: unknown = scan.overflow
		? null
		: attempt(() => JSON.parse(Buffer.from(scan.token, "latin1").toString("utf8")));
	if (scan.mode === 1) scan.field = typeof parsed === "string" ? NAMES.indexOf(parsed) : -1;
	if (scan.mode === 2 && scan.field >= 0) {
		scan.kinds[scan.field] = typeof parsed === "string" ? TEXT : OTHER;
		scan.texts[scan.field] = typeof parsed === "string" ? parsed : "";
	}
	scan.mode = 0;
	scan.token = "";
	scan.overflow = false;
}

function capture(scan: Scan, byte: number): void {
	if (scan.token.length >= MAX_TOKEN) scan.overflow = true;
	else scan.token += String.fromCharCode(byte);
}

export function scanByte(scan: Scan, byte: number): void {
	if (scan.root === 2) return;
	if (scan.inString) {
		if (scan.mode !== 0) capture(scan, byte);
		if (scan.escaped) scan.escaped = false;
		else if (byte === 0x5c) scan.escaped = true;
		else if (byte === 0x22) {
			scan.inString = false;
			if (scan.mode !== 0) settle(scan);
		}
		return;
	}
	if (byte === 0x20 || byte === 0x09 || byte === 0x0d) return;
	if (scan.root === 0 && byte === 0xef) {
		scan.root = -1;
		return;
	}
	if (scan.root === -1 && byte === 0xbb) {
		scan.root = -2;
		return;
	}
	if (scan.root === -2 && byte === 0xbf) {
		scan.root = 0;
		return;
	}
	if (scan.root <= 0) {
		scan.root = scan.root === 0 && byte === 0x7b ? 1 : 2;
		if (scan.root === 1) {
			scan.depth = 1;
			scan.expectKey = true;
		}
		return;
	}
	if (byte === 0x22) {
		scan.inString = true;
		if (scan.depth === 1 && scan.expectKey) scan.mode = 1;
		else if (scan.depth === 1 && scan.pending) {
			scan.mode = 2;
			scan.pending = false;
		}
		if (scan.mode !== 0) scan.token = '"';
		return;
	}
	if (byte === 0x7b || byte === 0x5b) {
		if (scan.depth === 1 && scan.pending) {
			scan.kinds[scan.field] = OTHER;
			scan.pending = false;
		}
		scan.depth++;
		return;
	}
	if (byte === 0x7d || byte === 0x5d) {
		scan.depth--;
		return;
	}
	if (scan.depth !== 1) return;
	if (byte === 0x3a) {
		scan.expectKey = false;
		scan.pending = scan.field >= 0;
		return;
	}
	if (byte === 0x2c) {
		scan.expectKey = true;
		scan.field = -1;
		scan.pending = false;
		return;
	}
	if (scan.pending) {
		scan.kinds[scan.field] = byte === 0x6e ? NULLISH : OTHER;
		scan.pending = false;
	}
}

function usable(scan: Scan, index: number): string | null {
	const text = scan.texts[index]?.trim();
	return scan.root === 1 && scan.kinds[index] === TEXT && text ? text : null;
}

function sessionField(scan: Scan): number {
	const kind = scan.kinds[1];
	return kind === ABSENT || kind === NULLISH || (kind === TEXT && usable(scan, 1) === null) ? 2 : 1;
}

export function attribute(scan: Scan, agentId: string, sessionKeys: readonly string[]): "owned" | "retained" | "other" {
	const agent = usable(scan, 0);
	if (agent !== null && agent !== agentId) return "other";
	const session = usable(scan, sessionField(scan));
	if (agent === null || session === null) return "retained";
	return sessionKeys.includes(session) ? "owned" : "other";
}
