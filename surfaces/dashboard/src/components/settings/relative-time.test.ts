import { expect, test } from "bun:test";
import { relativeTime } from "./rows";

test("relative days agree with their count", () => {
	const now = Date.parse("2026-12-26T00:00:00.000Z");
	expect(relativeTime("2026-12-25T00:00:00.000Z", now)).toBe("1 day ago");
	expect(relativeTime("2026-12-24T00:00:00.000Z", now)).toBe("2 days ago");
});
