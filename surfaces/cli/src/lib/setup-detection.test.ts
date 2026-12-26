import "../../../../tests/support/connector-safety.js";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectExistingSetup } from "./setup-detection.js";

test("detects identity files", () => {
	const workspace = mkdtempSync(join(tmpdir(), "signet-setup-detection-"));
	try {
		writeFileSync(join(workspace, "AGENTS.md"), "agent rules\n");
		expect(detectExistingSetup(workspace).identityFiles).toEqual(["AGENTS.md"]);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});
