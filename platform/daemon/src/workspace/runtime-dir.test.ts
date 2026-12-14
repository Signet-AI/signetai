import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureRuntimeDirectory } from "./runtime-dir";

let dir = "";

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "signet-runtime-dir-")));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const mode = (path: string) => statSync(path).mode & 0o777;

describe.skipIf(process.platform === "win32")("ensureRuntimeDirectory", () => {
	it("creates a missing runtime directory readable by its owner only", async () => {
		const runtime = join(dir, "ws", "runtime");
		await ensureRuntimeDirectory(runtime);
		expect(mode(runtime)).toBe(0o700);
	});

	it("narrows an existing runtime directory that others can read", async () => {
		const runtime = join(dir, "runtime");
		mkdirSync(runtime);
		chmodSync(runtime, 0o755);
		await ensureRuntimeDirectory(runtime);
		expect(mode(runtime)).toBe(0o700);
	});

	it("keeps a runtime directory that is already narrower", async () => {
		const runtime = join(dir, "runtime");
		mkdirSync(runtime);
		chmodSync(runtime, 0o500);
		try {
			await ensureRuntimeDirectory(runtime);
			expect(mode(runtime)).toBe(0o500);
		} finally {
			chmodSync(runtime, 0o700);
		}
	});
});
