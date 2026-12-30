import { createHash } from "node:crypto";
import { parseTranscriptSkills, stripInternalMemoryContext } from "@signet/core";
import { fallbackSentence, normalizeMarkdownBody } from "../../sources/lifecycle/artifact-body";
import type {
	CanonicalSnapshot,
	CanonicalSnapshotInput,
	ContentComputeRequest,
	ContentComputeResults,
	NormalizedTranscript,
	TranscriptSkillScan,
} from "./compute";
import { ClientTranscriptRefusedError, readClientTranscriptFile } from "../capture/client-file";
import { readTranscriptSource } from "./source";
import { transcriptCopyRelation } from "../store/transcript-copy";
import { normalizeSessionTranscript } from "../store/normalization";
import {
	canonicalSessionText,
	inferTranscriptSourceFormat,
	isLaterLiveTurn,
	writeCanonicalTranscriptSnapshot,
} from "../store/jsonl";

function sha256(value: Uint8Array | string): string {
	return createHash("sha256").update(value).digest("hex");
}

function normalizeTranscript(
	harness: string,
	raw: string,
	transcript?: string,
	toolOutput?: boolean,
): NormalizedTranscript {
	const base = transcript || (raw ? normalizeSessionTranscript(harness, raw, undefined, toolOutput) : "");
	return {
		snapshot: stripInternalMemoryContext(base),
		empty: base.trim().length === 0,
		sourceFormat: raw ? inferTranscriptSourceFormat(raw) : "normalized",
		sha256: sha256(base || raw),
	};
}

async function scanTranscriptSkills(
	path: string,
	agentsDir: readonly string[],
	maxBytes: number,
): Promise<TranscriptSkillScan> {
	let content: string;
	try {
		content = (await readClientTranscriptFile(path, { agentsDir, maxBytes })).content;
	} catch (error) {
		if (error instanceof ClientTranscriptRefusedError) throw error;
		return { status: "unreadable", error: error instanceof Error ? error.message : String(error) };
	}
	return parseSkills(content);
}

function parseSkills(content: string): TranscriptSkillScan {
	return { status: "parsed", ...parseTranscriptSkills(content) };
}

async function writeSnapshot(input: CanonicalSnapshotInput): Promise<CanonicalSnapshot | null> {
	let held: readonly string[] = [];
	const records = await writeCanonicalTranscriptSnapshot(
		{
			...input,
			onWaitingTurnsHeld(ids) {
				held = ids;
			},
		},
		{ lockHeld: true },
	);
	if (!records) return null;
	const text = canonicalSessionText(records);
	const kept = input.preserveExistingSession ? [] : records.filter((record) => isLaterLiveTurn(input, record));
	if (!kept.length) return { text, covered: text, later: [], held };
	return {
		held,
		text,
		covered: canonicalSessionText(records.slice(0, -kept.length)),
		later: kept.map(({ role, content, captured_at: capturedAt }) => ({ role, content, capturedAt })),
	};
}

export async function runContentOperation(
	request: ContentComputeRequest,
	signal?: AbortSignal,
): Promise<ContentComputeResults[ContentComputeRequest["op"]]> {
	switch (request.op) {
		case "source":
			return readTranscriptSource(request.path, request.agentsDir, request.harness, {
				signal,
				toolOutput: request.toolOutput,
			});
		case "normalize":
			return normalizeTranscript(request.harness, request.raw, request.transcript, request.toolOutput);
		case "snapshot":
			return {
				snapshot: stripInternalMemoryContext(request.transcript),
				sourceFormat: request.raw ? inferTranscriptSourceFormat(request.raw) : "normalized",
			};
		case "write-snapshot":
			return writeSnapshot(request.input);
		case "plan-turn-snapshot":
		case "plan-live-turns":
		case "convert-turns":
		case "deletion-fence":
		case "compare-copy":
			throw new Error("Turn planning requires an owner exchange");
		case "artifact": {
			const content = normalizeMarkdownBody(request.transcript);
			const { session } = request;
			const held =
				typeof session === "object"
					? ["equal", "prefix"].includes(transcriptCopyRelation("artifact", content, session.text))
					: session === "written";
			return {
				content: held ? "" : content,
				contentSha256: createHash("sha256").update(content, "utf8").digest("hex"),
				memorySentence: fallbackSentence(content, request.project, request.harness, "transcript"),
			};
		}
		case "skills":
			return scanTranscriptSkills(request.path, request.agentsDir, request.maxBytes);
		case "skills-content":
			return parseSkills(request.raw);
		case "json":
			return new TextEncoder().encode(JSON.stringify(request.value));
	}
}
