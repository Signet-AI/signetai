import { expect, test } from "bun:test";
import { LABEL } from "./turn-parts";
import { splitTranscriptText } from "./turn-split";

const render = (text: string) =>
	splitTranscriptText(text)
		.map(({ role, content }) => `\n${LABEL[role]}${content}`)
		.join("")
		.slice(1);

test("20,000 random texts render back from their turns", () => {
	const pieces = [
		..."User: |Assistant: |Human: |user:|ASSISTANT :|User:|System: |\n|\n\n|\r|\r\n| |  |a|é|😀|\u2028|\u0000|\uFEFF|\ud800|x User: y".split(
			"|",
		),
	];
	let seed = 0x9e3779b9;
	const pick = (n: number) => {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		return (seed >>> 0) % n;
	};
	for (let i = 0; i < 20_000; i++) {
		const text = Array.from({ length: pick(24) }, () => pieces[pick(pieces.length)]).join("");
		if (render(text) !== text) expect(render(text)).toBe(text);
	}
});

test.each([
	["", []],
	["\n", [["unknown", "\n"]]],
	[
		"\nUser: a",
		[
			["unknown", ""],
			["user", "a"],
		],
	],
	["User: ", [["user", ""]]],
	[
		"User: \nAssistant: \n",
		[
			["user", ""],
			["assistant", "\n"],
		],
	],
	[
		"notes\n\nUser: a\r\n\r\nb\r\n",
		[
			["unknown", "notes\n"],
			["user", "a\r\n\r\nb\r\n"],
		],
	],
	["User: a\rAssistant: b", [["user", "a\rAssistant: b"]]],
	[
		"Human: a\nb\nuser: c\nAssistant : d\nUser:e",
		[
			["unknown", "Human: a\nb"],
			["unknown", "user: c"],
			["unknown", "Assistant : d"],
			["unknown", "User:e"],
		],
	],
	["User: a\n Assistant: b\nsaid User: c\nSystem: d\n\n", [["user", "a\n Assistant: b\nsaid User: c\nSystem: d\n\n"]]],
	[
		"User: a\u0000b\nAssistant: \u0000",
		[
			["user", "a\u0000b"],
			["assistant", "\u0000"],
		],
	],
	["User\n: a", [["unknown", "User\n: a"]]],
] as const)("%j", (text, turns) => {
	expect(splitTranscriptText(text).map(({ role, content }) => [role, content])).toEqual(turns.map((turn) => [...turn]));
	expect(render(text)).toBe(text);
});
