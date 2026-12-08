import { expect, test } from "bun:test";
import { chunkMarkdownHierarchically } from "../import";

test("a heading line of whitespace is chunked in linear time", () => {
	const started = performance.now();
	const chunks = chunkMarkdownHierarchically(`#${" ".repeat(100_000)}\r\nbody`);
	expect(performance.now() - started).toBeLessThan(500);
	expect(chunks.map((chunk) => chunk.text).join("\n")).toContain("body");
});

test("a heading with a title still starts its own section", () => {
	const chunks = chunkMarkdownHierarchically("intro\n## Title\nbody");
	expect(chunks.some((chunk) => chunk.text.includes("## Title") && chunk.text.includes("body"))).toBe(true);
});
