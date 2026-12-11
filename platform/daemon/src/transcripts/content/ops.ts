import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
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
import { normalizeSessionTranscript } from "../store/normalization";
import { canonicalSessionText, inferTranscriptSourceFormat, writeCanonicalTranscriptSnapshot } from "../store/jsonl";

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

async function readTranscriptSource(path: string, harness: string): Promise<TranscriptSourceRead> {
	const resolvedPath = await realpath(path);
	const before = await stat(resolvedPath);
	const bytes = await readFile(resolvedPath);
	const after = await stat(resolvedPath);
	if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytes.byteLength !== after.size) {
		throw new Error(`transcript source changed while reading: ${resolvedPath}`);
	}
	const raw = bytes.toString("utf8");
	return {
		...normalizeTranscript(harness, raw),
		raw,
		fingerprint: { path: resolvedPath, sha256: sha256(bytes), sizeBytes: bytes.byteLength, mtimeMs: after.mtimeMs },
	};
}

async function scanTranscriptSkills(path: string, maxBytes: number): Promise<TranscriptSkillScan> {
	let content: string;
	try {
		const metadata = await stat(path);
		if (!metadata.isFile()) return { status: "skipped", reason: "not_file" };
		if (metadata.size > maxBytes) return { status: "skipped", reason: "oversized", size: metadata.size };
		content = await readFile(path, "utf8");
	} catch (error) {
		return { status: "unreadable", error: error instanceof Error ? error.message : String(error) };
	}
	return parseSkills(content);
}

function parseSkills(content: string): TranscriptSkillScan {
	try {
		return { status: "parsed", ...parseTranscriptSkills(content) };
	} catch (error) {
		return { status: "failed", error: error instanceof Error ? error.message : String(error) };
	}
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
			return readTranscriptSource(request.path, request.harness);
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
			return scanTranscriptSkills(request.path, request.maxBytes);
		case "skills-content":
			return parseSkills(request.raw);
		case "json":
			return new TextEncoder().encode(JSON.stringify(request.value));
	}
}
