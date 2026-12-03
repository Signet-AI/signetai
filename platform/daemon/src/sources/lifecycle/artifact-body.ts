import { createHash } from "node:crypto";
import { basename } from "node:path";

function normalizeLf(text: string): string {
	return text.replace(/\r\n?/g, "\n");
}

export function normalizeMarkdownBody(body: string): string {
	const lines = normalizeLf(body)
		.split("\n")
		.map((line) => line.replace(new RegExp(`[ ${String.fromCharCode(9)}]+$`), ""));
	while (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}
	return lines.join("\n");
}

export function hashNormalizedBody(body: string): string {
	return createHash("sha256").update(normalizeMarkdownBody(body), "utf8").digest("hex");
}

export function pickAnchor(body: string, project: string | null, harness: string | null): string {
	const path = project ? basename(project.trim()) : "";
	if (path.length > 0) return path;

	const issue = body.match(/\b(?:PR|pr|issue|Issue|task|TASK)[-#:\s]*([A-Za-z0-9._-]+)\b/);
	if (issue?.[0]) return issue[0].replace(/\s+/g, "");

	const token = body.match(
		/\b(?:(?:platform|surfaces|integrations|libs|dist|runtimes|plugins|web|memorybench|packages)\/[A-Za-z0-9._/-]+|[A-Za-z0-9._-]+\.(?:ts|tsx|js|jsx|rs|md))\b/,
	);
	if (token?.[0]) return token[0];

	if (harness && harness.trim().length > 0) return harness.trim();
	return "session";
}

export function fallbackSentence(
	body: string,
	project: string | null,
	harness: string | null,
	sourceKind: string,
): string {
	const anchor = pickAnchor(body, project, harness);
	return sourceKind === "compaction"
		? `Compaction for ${anchor} preserved durable context, linked the active session state, and captured this summary for later MEMORY.md projection and drill-down.`
		: `Session ${anchor} captured durable ${sourceKind} context, preserved lineage metadata, and recorded this artifact for MEMORY.md projection and later drill-down.`;
}
