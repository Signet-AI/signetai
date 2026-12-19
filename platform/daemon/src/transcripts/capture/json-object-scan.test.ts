import { describe, expect, it } from "bun:test";
import { JsonObjectScan } from "./json-object-scan";

function accepts(text: string, split = text.length): boolean {
	const bytes = Buffer.from(text, "utf8");
	const scan = new JsonObjectScan();
	for (let at = 0; at < bytes.length; at += split) {
		if (!scan.push(bytes.subarray(at, at + split))) return false;
	}
	return scan.complete;
}

function parses(text: string): boolean {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value);
	} catch {
		return false;
	}
}

const SAMPLES = [
	'{"a":1,"b":[true,false,null,-0.5e+3,{"c":"d\\n\\u00e9\\"x"}],"e":{}}',
	'{"type":"user","message":{"role":"user","content":"hi \\\\ there"},"n":[1,2,[3,[4]]]}  ',
	'{ "a" : [ ] , "b" : { } }\r',
	'{"s":"caf\u00e9 \u{1f600}","z":0,"y":10.25E-2}',
];

const ALPHABET = '{}[]:,"\\/ 0123456789.eE+-tfnrulas\t\u00e9';

function mutate(text: string, seed: number): string {
	let state = seed;
	const next = (limit: number): number => {
		state = (state * 1103515245 + 12345) & 0x7fffffff;
		return state % limit;
	};
	const chars = [...text];
	for (let edit = 0; edit < 1 + next(3); edit++) {
		const at = next(chars.length + 1);
		const kind = next(3);
		if (kind === 0) chars.splice(at, 1);
		else if (kind === 1) chars.splice(at, 0, ALPHABET[next(ALPHABET.length)] ?? " ");
		else chars[at] = ALPHABET[next(ALPHABET.length)] ?? " ";
	}
	return chars.join("");
}

describe("JsonObjectScan", () => {
	it("accepts JSON objects and rejects other values", () => {
		expect(accepts("{}")).toBe(true);
		expect(accepts('{"a":[1,2,{"b":null}]}')).toBe(true);
		expect(accepts("[]")).toBe(false);
		expect(accepts('"x"')).toBe(false);
		expect(accepts("12")).toBe(false);
		expect(accepts("")).toBe(false);
		expect(accepts('{"a":1')).toBe(false);
		expect(accepts("{}x")).toBe(false);
		expect(accepts("{} {}")).toBe(false);
	});

	it("reaches the same answer when the bytes arrive one at a time", () => {
		for (const sample of SAMPLES) expect(accepts(sample, 1)).toBe(true);
		expect(accepts('{"a":tru}', 1)).toBe(false);
	});

	it("accepts a deeply nested object without recursion", () => {
		const depth = 200_000;
		expect(accepts(`{"a":${"[".repeat(depth)}${"]".repeat(depth)}}`, 4096)).toBe(true);
		expect(accepts(`{"a":${"[".repeat(depth)}${"]".repeat(depth - 1)}}`, 4096)).toBe(false);
	});

	it("agrees with JSON.parse on mutated documents", () => {
		let seed = 1;
		for (const sample of SAMPLES) {
			for (let round = 0; round < 3000; round++) {
				const text = mutate(sample, seed++);
				expect({ text, accepted: accepts(text, 1 + (seed % 7)) }).toEqual({ text, accepted: parses(text) });
			}
		}
	});
});
