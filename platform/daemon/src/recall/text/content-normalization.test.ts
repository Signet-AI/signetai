import { describe, expect, it } from "bun:test";
import { normalizeAndHashContent as rustNormalizeAndHashContent } from "@signet/native";
import { normalizeAndHashContent, normalizeContentForStorage } from "./content-normalization";

describe("content normalization", () => {
	it("keeps the native-less fallback byte-identical to Rust on adversarial Unicode", () => {
		const inputs = [
			"",
			" \t\n ",
			"...!?;:,",
			"Likes Coffee.",
			"é",
			"e\u0301",
			"a\r\nb",
			"a\rb",
			"a\tb",
			"😀\t☕!",
			"\ufeffbom",
			"a\ufeffb",
			"bom\ufeff",
			"\u0085nel\u0085",
			"a\u0085b",
			"ΟΣ",
			"ΣΟΣ",
			"İ",
			"ß",
			...[
				"\u000b",
				"\u000c",
				"\u00a0",
				"\u1680",
				"\u180e",
				"\u2000",
				"\u2001",
				"\u2002",
				"\u2003",
				"\u2004",
				"\u2005",
				"\u2006",
				"\u2007",
				"\u2008",
				"\u2009",
				"\u200a",
				"\u200b",
				"\u2028",
				"\u2029",
				"\u202f",
				"\u205f",
				"\u3000",
			].flatMap((space) => [space, `${space}A${space}B!${space}`]),
		];
		const code = `
			import { mock } from "bun:test";
			mock.module(${JSON.stringify(import.meta.resolve("@signet/native"))}, () => { throw new Error("native intentionally unavailable"); });
			const { normalizeAndHashContent } = await import(${JSON.stringify(new URL("./content-normalization.ts", import.meta.url).href)});
			console.log(JSON.stringify(${JSON.stringify(inputs)}.map(normalizeAndHashContent)));
		`;
		const child = Bun.spawnSync([process.execPath, "-e", code], { env: process.env });
		expect(child.exitCode).toBe(0);
		const results: unknown = JSON.parse(new TextDecoder().decode(child.stdout));
		expect(results).toEqual(inputs.map(rustNormalizeAndHashContent));
	});
	it("preserves multiline markdown tables in storage content", () => {
		const input = ["  ## Session Logs", "", "| id | kind |", "|----|------|", "| a | summary |", ""].join("\n");

		const result = normalizeContentForStorage(input);

		expect(result).toBe(["## Session Logs", "", "| id | kind |", "|----|------|", "| a | summary |"].join("\n"));
		expect(result.includes("\n| id | kind |")).toBe(true);
	});

	it("keeps semantic hashes stable across formatting-only whitespace differences", () => {
		const multi = ["## Session Logs", "", "| id | kind |", "|----|------|", "| a | summary |"].join("\n");
		const flat = "## Session Logs | id | kind | |----|------| | a | summary |";

		const left = normalizeAndHashContent(multi);
		const right = normalizeAndHashContent(flat);

		expect(left.storageContent).toContain("\n");
		expect(right.storageContent).not.toContain("\n");
		expect(left.normalizedContent).toBe(right.normalizedContent);
		expect(left.contentHash).toBe(right.contentHash);
	});
});
