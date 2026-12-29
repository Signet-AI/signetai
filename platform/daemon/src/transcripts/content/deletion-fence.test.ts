import { expect, test } from "bun:test";
import { evidenceTurns } from "../store/evidence-turns";
import { TRANSCRIPT_PREFIX_SEED, transcriptPrefix } from "../store/jsonl";
import type { TurnPlanMessage } from "./compute";
import { computeDeletionFence, FENCE_REWIND } from "./deletion-fence";

const pieces = [
	"User: ",
	"Assistant: ",
	"Human:",
	"user",
	"ASSISTANT :",
	"User\u2028:",
	"System: ",
	"\n",
	"\n",
	"\n\n",
	"\r",
	"\r\n",
	" ",
	"a",
	"é😀",
	"\u2028",
	"\u0000",
	"\uFEFF",
	"x User: y",
	"[1]",
	"{bad",
];
const records = [
	'{"role":"user","content":"hi\\r\\nthere"}',
	'{"role":"assistant","content":[{"type":"text","text":"yes"}]}',
	'[{"role":"user","content":"one"},{"role":"assistant","content":"two"}]',
	'{"type":"message","message":{"role":"user","content":[{"type":"tool_result","content":"out"}]}}',
	'{"note":1}',
];

function expected(harness: string, text: string): string[] {
	let hash = TRANSCRIPT_PREFIX_SEED;
	return evidenceTurns(harness, text, text)
		.filter(({ content }) => content)
		.map((turn) => (hash = transcriptPrefix([turn], hash)));
}

function store(text: string, pick: (n: number) => number, hashes: string[] = []) {
	const bytes = Buffer.from(text);
	let done = false;
	let steps = 0;
	const exchange = async (message: TurnPlanMessage) => {
		if (message.kind !== "fence") throw new Error("Unexpected message");
		steps++;
		const { step } = message;
		if ("cursor" in step) {
			const offset = typeof step.cursor === "object" && step.cursor ? step.cursor.offset : 0;
			const end = Math.min(bytes.length, offset + 1 + pick(9));
			const cursor = end < bytes.length ? { position: "80", part: 0, offset: end } : null;
			return { action: "page", bytes: bytes.subarray(offset, end).toString("base64"), cursor } as const;
		}
		if ("rewind" in step) {
			expect(step.rewind).toBe(hashes.length);
			hashes.length = Math.max(0, hashes.length - FENCE_REWIND);
			return undefined;
		}
		expect(step.count).toBe(hashes.length);
		hashes.push(...step.hashes);
		done = step.done;
		return undefined;
	};
	const run = (harness: string) =>
		computeDeletionFence(
			{ op: "deletion-fence", harness, count: hashes.length, hash: hashes.at(-1) ?? TRANSCRIPT_PREFIX_SEED },
			exchange,
			new AbortController().signal,
		);
	return { hashes, run, done: () => done, steps: () => steps };
}

test("20,000 random texts cut into pages get the hashes of the whole text, also after a part was stored", async () => {
	let seed = Number(process.env.SIGNET_TURN_TEST_SEED) || 0x51f15e;
	const pick = (n: number) => {
		seed ^= seed << 13;
		seed ^= seed >>> 17;
		seed ^= seed << 5;
		return (seed >>> 0) % n;
	};
	let structured = 0;
	for (let i = 0; i < 20_000; i++) {
		const source = i % 4 ? pieces : [...pieces, ...records, ...records.map((record) => `\n${record}\n`)];
		const text = Array.from({ length: pick(16) }, () => source[pick(source.length)] ?? "").join("");
		const harness = pick(2) ? "codex" : "claude-code";
		const whole = expected(harness, text);
		const kept = whole.slice(0, pick(whole.length + 1));
		if (i % 5 === 0) kept.push("f".repeat(64));
		const fence = store(text, pick, kept);
		await fence.run(harness);
		if (!fence.done() || JSON.stringify(fence.hashes) !== JSON.stringify(whole))
			expect({ text, harness, hashes: fence.hashes }).toEqual({ text, harness, hashes: whole });
		structured += Number(whole.length > 0 && text.includes('"role"'));
	}
	expect(structured).toBeGreaterThan(500);
}, 120_000);

test("records found after stored text hashes replace all of them", async () => {
	const text = `${Array.from({ length: 5000 }, (_, i) => `User: ${i}`).join("\n")}\n${records[0]}`;
	const fence = store(text, () => 60_000);
	const whole = expected("claude-code", text);
	expect(whole).toHaveLength(1);
	await fence.run("claude-code");
	expect(fence.hashes).toEqual(whole);
});
