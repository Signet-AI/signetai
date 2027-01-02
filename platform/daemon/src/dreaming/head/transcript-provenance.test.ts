import { expect, test } from "bun:test";
import { domainCall, open } from "@signet/core-binding";
import { sanitizeTranscriptForDreaming } from "../evidence/transcript-text";

const now = "2026-12-27T00:00:00.000Z";
const scope = { agentId: "default", project: null, compartmentId: null, sessionKey: null };

function checkQuotes(
	contents: readonly string[],
	quotes: readonly { source: number; quote: string }[],
	accepted: boolean,
) {
	const handle = open(":memory:", { networkFilesystem: false, now });
	try {
		const db = handle.connection();
		const add =
			db.prepare(`INSERT INTO session_transcripts(session_key,content,agent_id,created_at,updated_at,completed_at)
			VALUES (?,?,'default',?,?,?)`);
		for (const [index, content] of contents.entries()) add.run(`evidence-${index}`, content, now, now, now);
		db.exec(
			"INSERT INTO dreaming_passes(id,agent_id,mode,status,scope_key) VALUES('pass','default','incremental-content','running','default')",
		);
		const result = domainCall(handle, "head.commit", {
			requestId: "commit",
			now,
			deadlineMs: 5000,
			actor: { kind: "principal", principal: { kind: "local" } },
			target: { kind: "agent", scope },
			input: {
				input: {
					passId: "pass",
					entries: [
						{
							entryId: "head",
							text: "Witness",
							support: quotes.map(({ source, quote }) => ({ source_ref: `transcript:evidence-${source}`, quote })),
						},
					],
				},
			},
		});
		expect(result).toMatchObject(
			accepted ? { ok: true, code: "COMMITTED" } : { ok: false, code: "INVALID_PROVENANCE" },
		);
		if (accepted) {
			const reader = {
				principal: { kind: "local" } as const,
				requestedReach: { kind: "own", agentId: scope.agentId } as const,
				projects: null,
				now,
			};
			expect(domainCall(handle, "head.read", { reader, target: scope, input: { passId: "pass" } })).toMatchObject({
				committedEntries: [{ entryId: "head", support: quotes.map(({ quote }) => ({ quote })) }],
			});
		}
	} finally {
		handle.close();
	}
}

const deep = `${"[".repeat(200)}0${"]".repeat(200)}`;
const visible = '{"role":"user","content":"visible witness"}';

test.each([
	[
		"tool result and lone high surrogate",
		`${visible}\n{"type":"tool_result","content":"excluded witness \\ud83d"}`,
		"excluded witness",
		false,
	],
	[
		"reasoning and lone low surrogate",
		`${visible}\n{"type":"reasoning","content":"excluded witness \\udc00"}`,
		"excluded witness",
		false,
	],
	[
		"number overflow",
		`${visible}\n{"role":"tool","content":"excluded witness","value":1e400}`,
		"excluded witness",
		false,
	],
	["deep array", `${visible}\n{"role":"tool","content":"excluded witness","value":${deep}}`, "excluded witness", false],
	["valid user text with lone surrogate", '{"role":"user","content":"cut emoji \\ud83d end"}', "User: cut emoji", true],
	["raw user JSON with lone surrogate", '{"role":"user","content":"cut emoji \\ud83d end"}', '"role":"user"', false],
	[
		"valid user text with deep ignored field",
		`{"role":"user","content":"visible witness","value":${deep}}`,
		"User: visible witness",
		true,
	],
	["literal escaped backslash", '{"role":"user","content":"cut emoji \\\\ud83d end"}', "\\ud83d end", true],
	["paired surrogates", '{"role":"user","content":"planet \\ud83c\\udf0d"}', "User: planet 🌍", true],
	["genuinely invalid JSON", `${visible}\n{"role":"user","x":[1,]}`, '"x":[1,]', true],
	[
		"JavaScript whitespace",
		"tool_use\u0085: foo\nthinking\ufeff: excluded witness\nUser: visible witness",
		"excluded witness",
		false,
	],
	["non-Unicode case folding", "<thin\u212aing>visible witness</thinking>", "visible witness", true],
] as const)("matches Dreaming quote decisions: %s", (_case, content, quote, accepted) => {
	expect(sanitizeTranscriptForDreaming(content).includes(quote)).toBe(accepted);
	checkQuotes([content], [{ source: 0, quote }], accepted);
});

test.each([
	["single", [17]],
	["aggregate", [6, 6, 6]],
] as const)("%s large transcript evidence can be cited", (_case, sizes) => {
	const contents = sizes.map((size, index) => `${"x".repeat(size * 1024 * 1024)}\nUser: witness ${index}`);
	const quotes = contents.map((content, source) => {
		const quote = `User: witness ${source}`;
		expect(sanitizeTranscriptForDreaming(content).includes(quote)).toBe(true);
		return { source, quote };
	});
	checkQuotes(contents, quotes, true);
});
