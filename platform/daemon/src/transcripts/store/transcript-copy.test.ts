import { expect, test } from "bun:test";
import { copyText, transcriptCopyRelation } from "./transcript-copy";

const session = "User: one  \r\n\r\nstill one\t\nAssistant: two\n\n";
const artifact = "User: one\n\nstill one\nAssistant: two";

test.each([
	["equal", artifact, "equal"],
	["an earlier end of the session", "User: one\n\nstill one", "prefix"],
	["cut inside a line", "User: one\n\nstill", "different"],
	["more text than the session", `${artifact}\nUser: three`, "longer"],
	["one other letter", artifact.replace("two", "twO"), "different"],
	["not normalized", session, "different"],
	["empty", "", "different"],
	["composed letters", artifact.replace("o", "o\u0301"), "different"],
] as const)("an artifact copy that is %s", (_name, copy, relation) => {
	expect(transcriptCopyRelation("artifact", copy, session)).toBe(relation);
});

test("a summary copy is compared with the text Dreaming stored", () => {
	const spoken = "User: go\nTool: secret output\nmore output\nAssistant: done\n\n\n\nnext";
	expect(copyText("summary", spoken)).toBe("User: go\nAssistant: done\n\nnext");
	expect(transcriptCopyRelation("summary", "User: go\nAssistant: done\n\nnext", spoken)).toBe("equal");
	expect(transcriptCopyRelation("summary", "User: go\nAssistant: done", spoken)).toBe("prefix");
	expect(transcriptCopyRelation("summary", spoken, spoken)).toBe("different");
});

test("a copy of any text equals its session", () => {
	let seed = 4711;
	const pick = <T>(items: readonly T[]): T => {
		seed = (seed * 48271) % 2147483647;
		return items[seed % items.length] as T;
	};
	const pieces = [
		"User: ",
		"Assistant: ",
		"Tool: x",
		"a",
		" ",
		"\t",
		"\n",
		"\r\n",
		"\r",
		"\n\n\n",
		"é🙂",
		'{"role":"user","content":"j"}',
		"[1]",
	];
	for (let i = 0; i < 3000; i++) {
		const text = Array.from({ length: 1 + (i % 25) }, () => pick(pieces)).join("");
		for (const kind of ["artifact", "summary"] as const) {
			const copy = copyText(kind, text);
			if (copy) expect(transcriptCopyRelation(kind, copy, text)).toBe("equal");
		}
	}
});
