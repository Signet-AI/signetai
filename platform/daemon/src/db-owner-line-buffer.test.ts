import { expect, test } from "bun:test";
import { DB_OWNER_FRAME_PART_CHARS, DbOwnerLineBuffer, encodeDbOwnerMessage } from "./db-owner-line-buffer";

test("DB owner framing bounds fragmented and complete frames in UTF-8 bytes", () => {
	for (const terminated of [false, true]) {
		const buffer = new DbOwnerLineBuffer(8);
		expect(buffer.read("ΣΣ")).toEqual([]);
		expect(() => buffer.read(`ΣΣx${terminated ? "\n" : ""}`)).toThrow(
			expect.objectContaining({ code: "DB_OWNER_FRAME_TOO_LARGE" }),
		);
		expect(buffer.read("ready\n")).toEqual(["ready"]);
	}
});

test("DB owner framing preserves split records, empty lines and Unicode", () => {
	const buffer = new DbOwnerLineBuffer();
	expect(buffer.read('{"text":"')).toEqual([]);
	expect(buffer.read('Σ"}\n\n{"next":')).toEqual(['{"text":"Σ"}', ""]);
	expect(buffer.read('true}\n{"tail":1}')).toEqual(['{"next":true}']);
	expect(buffer.read("\n")).toEqual(['{"tail":1}']);
	expect(buffer.read("")).toEqual([]);
});

test("DB owner framing discards an interrupted owner's partial record", () => {
	const buffer = new DbOwnerLineBuffer();
	expect(buffer.read('{"old":')).toEqual([]);
	buffer.reset();
	expect(buffer.read('{"type":"ready"}\n')).toEqual(['{"type":"ready"}']);
});

test("DB owner framing receives a staged capture payload within its existing admission budget", () => {
	const buffer = new DbOwnerLineBuffer();
	const transcript = "x".repeat(10 * 1024 * 1024);
	const frame = JSON.stringify({ transcript, rawTranscript: transcript });
	const records: string[] = [];
	const started = performance.now();
	for (let offset = 0; offset < frame.length; offset += 1024) {
		records.push(...buffer.read(frame.slice(offset, offset + 1024)));
	}
	records.push(...buffer.read("\n"));
	expect(records).toEqual([frame]);
	expect(performance.now() - started).toBeLessThan(2_000);
});

test("DB owner messages larger than one frame travel as bounded parts and reassemble exactly", () => {
	const value = `${"a".repeat(DB_OWNER_FRAME_PART_CHARS - 1)}😀${"Σ".repeat(DB_OWNER_FRAME_PART_CHARS)}\u2028tail`;
	const serialized = JSON.stringify({ type: "submit", value });
	const frames = [...encodeDbOwnerMessage(serialized)];
	expect(frames.length).toBeGreaterThan(2);
	for (const frame of frames) expect(Buffer.byteLength(frame)).toBeLessThan(16 * 1024 * 1024);
	const buffer = new DbOwnerLineBuffer();
	const received: string[] = [];
	const stream = Buffer.from([...frames, '{"type":"next"}\n'].join(""));
	const decoder = new TextDecoder();
	for (let offset = 0; offset < stream.length; offset += 1_000_003)
		received.push(...buffer.read(decoder.decode(stream.subarray(offset, offset + 1_000_003), { stream: true })));
	expect(received).toEqual([serialized, '{"type":"next"}']);
	expect(JSON.parse(received[0] ?? "").value).toBe(value);
});

test("DB owner message encoding refuses messages over the assembled byte limit before writing", () => {
	expect([...encodeDbOwnerMessage('{"a":1}')]).toEqual(['{"a":1}\n']);
	expect(() => encodeDbOwnerMessage("Σ".repeat(5), 9)).toThrow(
		expect.objectContaining({ code: "DB_OWNER_FRAME_TOO_LARGE" }),
	);
	expect([...encodeDbOwnerMessage("Σ".repeat(4), 9)]).toEqual([`${"Σ".repeat(4)}\n`]);
});

test("DB owner framing can discard oversized frames and messages, report their heads and keep reading", () => {
	const rejected: string[] = [];
	const buffer = new DbOwnerLineBuffer(8, (head, reason) => rejected.push(`${reason}:${head}`), 12);
	expect(buffer.read('{"id":"a"')).toEqual([]);
	expect(buffer.read("xxxxxxxx")).toEqual([]);
	expect(buffer.read('xx\n{"ok":1}\n')).toEqual(['{"ok":1}']);
	expect(buffer.read('\u001e{"id":\n\u001e"b"}xx\n\u001exxxxx\n\u001d\nnext\n')).toEqual(["next"]);
	expect(buffer.read("\u001e{}\nloose\n")).toEqual(["loose"]);
	expect(rejected).toEqual([
		'DB_OWNER_FRAME_TOO_LARGE:{"id":"a"',
		'DB_OWNER_FRAME_TOO_LARGE:{"id":',
		"DB_OWNER_FRAME_INVALID:{}",
	]);
});
