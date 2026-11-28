import { describe, expect, test } from "bun:test";
import { nativeHookBoundary } from "../hook-lifecycle.js";

describe("connector-supplied hook lifecycle", () => {
	test("applies only supplied boundaries and rejects unknown or inherited events", () => {
		const mapping = { sessionEndEvent: null, events: { reply: "turn", close: "final", invalid: "stop" } };
		expect(nativeHookBoundary(mapping, "reply")).toBe("turn");
		expect(nativeHookBoundary(mapping, "close")).toBe("final");
		for (const event of ["missing", "invalid", "toString", "constructor", "__proto__"]) {
			expect(nativeHookBoundary(mapping, event)).toBeUndefined();
		}
		expect(nativeHookBoundary(undefined, "close")).toBeUndefined();
	});
});
