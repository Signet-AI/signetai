import { expect, test } from "bun:test";
import { valueAfter } from "./src/clean";

const FORMS: readonly (readonly [RegExp, readonly string[]])[] = [
	[/^\s*command\s*=\s*(.*)$/, ["command", "="]],
	[/^\s*provider:\s*(.*)$/, ["provider:"]],
	[/^\s*memory\.provider:\s*(.*)$/, ["memory.provider:"]],
];
const SPACES = ["", " ", "\t", " \t ", "\r", "\n", "\u00a0", "\ufeff", "\u2028"];
const VALUES = ["", "x", "'a b' # note", "a\rb", "a\nb", "a\u2029b", "x \t", "x\r", "x\n", "\u0085"];

test("reads the same value as the expressions it replaced", () => {
	for (const [expression, tokens] of FORMS) {
		const names = [tokens.join(""), tokens.join(" "), tokens.join("\t\r"), `x${tokens[0]}`, tokens[0]?.slice(1) ?? ""];
		for (const name of names)
			for (const before of SPACES)
				for (const after of SPACES)
					for (const value of VALUES) {
						const line = `${before}${name}${after}${value}`;
						expect([line, valueAfter(line, ...tokens)]).toEqual([line, expression.exec(line)?.[1]]);
					}
	}
});

test.each(["\t", " ", "\n"])("reads 100,000 repeated %j in linear time", (space) => {
	const started = performance.now();
	expect(valueAfter(`command=${space.repeat(100_000)}x\r`, "command", "=")).toBeUndefined();
	expect(valueAfter(`command=${space.repeat(100_000)}x`, "command", "=")).toBe("x");
	expect(performance.now() - started).toBeLessThan(500);
});
