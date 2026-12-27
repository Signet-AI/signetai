import { expect, test } from "bun:test";
import { findLeak } from "./noninterference";

const tokens = ["atlasHRquokka", "73,000", "74,000"];

test("a random id that contains a salary figure is not a leak", () => {
	for (const id of ["8b873000-d514-4834-8364-b6ff9092c307", "person_9E3D8FA0E6F84C12BC2FC8674000A1FF"])
		expect(findLeak(JSON.stringify({ id }), tokens)).toBeUndefined();
	expect(findLeak(JSON.stringify({ createdAt: 1_766_873_000_123 }), tokens)).toBeUndefined();
});

test("a salary figure leaks as written, as a plain number and inside text", () => {
	for (const body of [
		{ text: "the award is 73,000." },
		{ amount: 74_000 },
		{ text: "award 73000" },
		{ text: "$74000." },
	])
		expect(findLeak(JSON.stringify(body), tokens)).toBeDefined();
	expect(findLeak(JSON.stringify({ text: "atlasHRquokka review" }), tokens)).toContain("atlasHRquokka in ");
});
