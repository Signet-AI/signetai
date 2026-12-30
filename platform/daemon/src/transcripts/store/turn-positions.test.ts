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

for (const prepend of [false, true]) {
	test(`one million ${prepend ? "prepending" : "appending"} positions fit within eight bytes`, () => {
		let last: Uint8Array = Buffer.of(128);
		for (let i = 0; i < 1_000_000; i++) {
			const [next] = prepend ? positionsBetween(null, last, 1) : positionsBetween(last, null, 1);
			if (!next || next.length > 8 || Math.sign(Buffer.compare(next, last)) !== (prepend ? -1 : 1))
				throw new Error(`Invalid key at ${i}: ${next?.length} bytes`);
			if (i % 10_000 === 0) {
				const [left, right] = prepend ? [next, last] : [last, next];
				const [mid] = positionsBetween(left, right, 1);
				if (!mid || Buffer.compare(left, mid) >= 0 || Buffer.compare(mid, right) >= 0)
					throw new Error(`Invalid middle key at ${i}`);
			}
			last = next;
		}
	});
}
