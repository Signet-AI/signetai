import { describe, expect, it } from "bun:test";
import { parseRememberResponse } from "./remember";

describe("parseRememberResponse", () => {
	it("keeps the replay mismatch flag only when the daemon sets it", () => {
		const stored = { id: "m1", content: "stored", deduped: true };
		expect(parseRememberResponse({ ...stored, replayMismatch: true })).toMatchObject({ replayMismatch: true });
		expect(parseRememberResponse(stored)).not.toHaveProperty("replayMismatch");
		expect(parseRememberResponse({ ...stored, replayMismatch: "yes" })).not.toHaveProperty("replayMismatch");
	});
});
