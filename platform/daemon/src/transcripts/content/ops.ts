import { createHash } from "node:crypto";
import { parseTranscriptSkills, stripInternalMemoryContext } from "@signet/core";
import { fallbackSentence, hashNormalizedBody, normalizeMarkdownBody } from "../../sources/lifecycle/artifact-body";
import type {
	CanonicalSnapshotInput,
	ContentComputeRequest,
	ContentComputeResults,
	NormalizedTranscript,
	TranscriptSkillScan,
	TranscriptSourceRead,
} from "./compute";
import { ClientTranscriptRefusedError, readClientTranscriptFile } from "../capture/client-file";
import { normalizeSessionTranscript } from "../store/normalization";
import { canonicalSessionText, inferTranscriptSourceFormat, writeCanonicalTranscriptSnapshot } from "../store/jsonl";
import { rewriteCanonicalTranscript, scanCanonicalTranscript } from "../store/jsonl-repair";
import { purgeAgentRepairEvidence } from "../store/repair-evidence";

function sha256(value: Uint8Array | string): string {
	return createHash("sha256").update(value).digest("hex");
}

function normalizeTranscript(harness: string, raw: string, transcript?: string): NormalizedTranscript {
	const base = transcript || (raw ? normalizeSessionTranscript(harness, raw) : "");
	return {
		snapshot: stripInternalMemoryContext(base),
		empty: base.trim().length === 0,
		sourceFormat: raw ? inferTranscriptSourceFormat(raw) : "normalized",
		sha256: sha256(base || raw),
	};
}

async function readTranscriptSource(
	path: string,
	agentsDir: readonly string[],
	harness: string,
): Promise<TranscriptSourceRead> {
	const file = await readClientTranscriptFile(path, { agentsDir });
	if (file.changed) throw new Error(`transcript source changed while reading: ${file.realPath}`);
	return {
		...normalizeTranscript(harness, file.content),
		raw: file.content,
		links: file.links,
		fingerprint: {
			path: file.realPath,
			sha256: sha256(file.bytes),
			sizeBytes: file.afterRead.sizeBytes,
			mtimeMs: file.afterRead.mtimeMs,
		},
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

async function writeSnapshot(input: CanonicalSnapshotInput): Promise<{ readonly text: string | null }> {
	const records = await writeCanonicalTranscriptSnapshot(input, { lockHeld: true });
	return { text: records ? canonicalSessionText(records) : null };
}

export async function runContentOperation(
	request: ContentComputeRequest,
): Promise<ContentComputeResults[ContentComputeRequest["op"]]> {
	switch (request.op) {
		case "source":
			return readTranscriptSource(request.path, request.agentsDir, request.harness);
		case "normalize":
			return normalizeTranscript(request.harness, request.raw, request.transcript);
		case "snapshot":
			return {
				snapshot: stripInternalMemoryContext(request.transcript),
				sourceFormat: request.raw ? inferTranscriptSourceFormat(request.raw) : "normalized",
			};
		case "write-snapshot":
			return writeSnapshot(request.input);
		case "artifact": {
			const content = normalizeMarkdownBody(request.transcript);
			return {
				content,
				contentSha256: hashNormalizedBody(content),
				memorySentence: fallbackSentence(content, request.project, request.harness, "transcript"),
			};
		}
		case "skills":
			return scanTranscriptSkills(request.path, request.agentsDir, request.maxBytes);
		case "skills-content":
			return parseSkills(request.raw);
		case "repair-canonical":
			return request.write ? rewriteCanonicalTranscript(request.path) : scanCanonicalTranscript(request.path);
		case "purge-repair-evidence":
			return purgeAgentRepairEvidence(request.basePath, request.agentId);
		case "json":
			return new TextEncoder().encode(JSON.stringify(request.value));
	}
}
