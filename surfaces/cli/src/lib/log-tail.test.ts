import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readLogTail } from "./log-tail.js";

const CHUNK = 64 * 1024;
const LINE_BYTES = 100;
let dir = "";

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "signet-log-tail-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const numbered = (count: number): string[] =>
	Array.from({ length: count }, (_, index) => String(index).padStart(LINE_BYTES - 1, "-"));

test.each([
	["away before the next chunk", 100],
	["partway into the next chunk", 3000 * LINE_BYTES - CHUNK - 1000],
	["after the next chunk", 3000 * LINE_BYTES - 1000],
])("a file truncated %s yields only whole lines it read, as partial", (_name, length) => {
	const written = numbered(3000);
	const path = join(dir, "signet-2026-01-02.log");
	writeFileSync(path, `${written.join("\n")}\n`);
	let truncated = false;

	const tail = readLogTail(dir, 5000, (line) => {
		if (!truncated) truncateSync(path, length);
		truncated = true;
		return line;
	});

	expect(tail.changed).toBe(true);
	expect(tail.lines.filter((line) => !written.includes(line))).toEqual([]);
});

test("a log removed after listing is skipped and the result is partial", () => {
	const older = join(dir, "signet-2026-01-01.log");
	writeFileSync(older, "older\n");
	writeFileSync(join(dir, "signet-2026-01-02.log"), "newer\n");

	const tail = readLogTail(dir, 10, (line) => {
		rmSync(older, { force: true });
		return line;
	});

	expect(tail).toMatchObject({ found: true, changed: true, lines: ["newer"] });
});

test("an open error other than a missing file surfaces", () => {
	symlinkSync("signet-2026-01-02.log", join(dir, "signet-2026-01-02.log"));

	expect(() => readLogTail(dir, 10, (line) => line)).toThrow("ELOOP");
});

test("a multi-byte character cut at a chunk boundary is decoded whole", () => {
	const line = `é${"x".repeat(CHUNK - 2)}`;
	writeFileSync(join(dir, "signet-2026-01-02.log"), `first\n${line}\n`);

	expect(readLogTail(dir, 10, (value) => value)).toMatchObject({ changed: false, lines: ["first", line] });
});
