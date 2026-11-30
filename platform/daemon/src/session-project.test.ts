import { describe, expect, it } from "bun:test";
import { sessionProjectContains } from "./session-project";

describe("sessionProjectContains", () => {
	it("accepts the stored project and paths inside it", () => {
		for (const requested of ["atlas", "atlas/", "atlas/sub", "atlas/./deeper/", "atlas\\sub", " atlas/sub "])
			expect({ requested, ok: sessionProjectContains("atlas", requested) }).toEqual({ requested, ok: true });
		expect(sessionProjectContains("/work/atlas", "/work/atlas/packages/core")).toBe(true);
	});

	it("refuses siblings, prefixes, escapes and other roots", () => {
		for (const requested of ["other", "atlas-other", "atlas/../other", "/abs/atlas", "..", "../atlas", "at"])
			expect({ requested, ok: sessionProjectContains("atlas", requested) }).toEqual({ requested, ok: false });
		expect(sessionProjectContains("/work/atlas", "/work/atlas2")).toBe(false);
		expect(sessionProjectContains(".", "anything")).toBe(false);
	});
});
