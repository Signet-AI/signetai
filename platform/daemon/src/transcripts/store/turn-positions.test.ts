import { expect, test } from "bun:test";
import { positionsBetween } from "./turn-positions";

test.each(["first", "middle", "last"])("1,000 positions stay ordered at the %s anchor", (where) => {
	let before = where === "first" ? null : Buffer.of(127);
	let after = where === "last" ? null : Buffer.of(128);
	for (let i = 0; i < 1000; i++) {
		const [key] = positionsBetween(before, after, 1);
		if (!key) throw new Error("Missing key");
		expect(key.length).toBeLessThan(200);
		expect(key.at(-1)).not.toBe(0);
		if (before) expect(Buffer.compare(before, key)).toBeLessThan(0);
		if (after) expect(Buffer.compare(key, after)).toBeLessThan(0);
		if (where === "first") after = key;
		else before = key;
	}
});

test("100,000 positions fit between consecutive keys", () => {
	const before = Buffer.of(127);
	const after = Buffer.of(128);
	const keys = positionsBetween(before, after, 100_000);
	expect(keys).toHaveLength(100_000);
	let previous = before;
	for (const key of keys) {
		expect(key.length).toBeLessThan(200);
		expect(Buffer.compare(previous, key)).toBeLessThan(0);
		previous = key;
	}
	expect(Buffer.compare(previous, after)).toBeLessThan(0);
});
