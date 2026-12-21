import { attempt } from "@signet/core";
import { sessionKeyForms } from "../../sessions/end-state";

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

export function feed(scan: Scan, bytes: Uint8Array, start: number, end: number): void {
	for (let i = start; i < end && scan.root !== 2; i++) scanByte(scan, bytes[i] ?? 0);
}

export function owns(scan: Scan, agentId: string, sessionKey: string): boolean {
	if (scan.root !== 1 || scan.kinds[0] !== TEXT || scan.texts[0] !== agentId) return false;
	const index = scan.kinds[1] === ABSENT || scan.kinds[1] === NULLISH ? 2 : 1;
	return scan.kinds[index] === TEXT && sessionKeyForms(sessionKey).some((key) => key === scan.texts[index]);
}

export function unattributed(scan: Scan): boolean {
	if (scan.root !== 1 || scan.kinds[0] !== TEXT) return true;
	const index = scan.kinds[1] === ABSENT || scan.kinds[1] === NULLISH ? 2 : 1;
	return scan.kinds[index] === ABSENT || scan.kinds[index] === NULLISH;
}

export function scanOwner(scan: Scan): { readonly agentId: string | null; readonly sessionKey: string | null } {
	if (unattributed(scan)) return { agentId: null, sessionKey: null };
	const index = scan.kinds[1] === ABSENT || scan.kinds[1] === NULLISH ? 2 : 1;
	return { agentId: scan.texts[0] ?? null, sessionKey: scan.texts[index] ?? null };
}
