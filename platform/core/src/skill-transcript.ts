export interface ParsedSkillInvocation {
	readonly skillName: string;
	readonly sessionId: string;
	readonly toolUseId: string;
	readonly cwd: string;
	readonly args: string;
	readonly success: boolean;
	readonly latencyMs: number;
	readonly createdAtMs: number;
}

interface PendingUse {
	readonly skillName: string;
	readonly sessionId: string;
	readonly cwd: string;
	readonly args: string;
	readonly at: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toMs(ts: unknown): number {
	if (typeof ts !== "string") return 0;
	const n = Date.parse(ts);
	return Number.isFinite(n) ? n : 0;
}

function toStr(value: unknown): string {
	return typeof value === "string" ? value : "";
}
export class TranscriptSkillParser {
	private readonly uses = new Map<string, PendingUse>();
	private readonly results = new Map<string, { readonly failed: boolean; readonly at: number }>();

	add(row: unknown): void {
		if (!isRecord(row)) return;

		const message = row.message;
		if (!isRecord(message)) return;
		const contentBlocks = message.content;
		if (!Array.isArray(contentBlocks)) return;

		const at = toMs(row.timestamp);

		for (const part of contentBlocks) {
			if (!isRecord(part)) continue;

			if (part.type === "tool_use" && part.name === "Skill") {
				const input = isRecord(part.input) ? part.input : {};
				const skillName = toStr(input.skill) || toStr(input.name) || toStr(input.skill_name);
				if (!skillName) continue;
				this.uses.set(toStr(part.id), {
					skillName,
					sessionId: toStr(row.sessionId),
					cwd: toStr(row.cwd),
					args: toStr(input.args) || JSON.stringify(input),
					at,
				});
			}

			if (part.type === "tool_result") {
				const id = toStr(part.tool_use_id);
				if (id) {
					this.results.set(id, { failed: part.is_error === true, at });
				}
			}
		}
	}

	finish(): { records: ParsedSkillInvocation[]; skipped: number } {
		let skipped = 0;
		const records: ParsedSkillInvocation[] = [];
		for (const [id, use] of this.uses) {
			const result = this.results.get(id);
			if (!result) {
				skipped++;
				continue;
			}
			const latencyMs = use.at > 0 && result.at >= use.at ? result.at - use.at : 0;
			records.push({
				skillName: use.skillName,
				sessionId: use.sessionId,
				toolUseId: id,
				cwd: use.cwd,
				args: use.args.slice(0, 2000),
				success: !result.failed,
				latencyMs,
				createdAtMs: use.at,
			});
		}

		return { records, skipped };
	}
}

export function parseTranscriptSkills(content: string): { records: ParsedSkillInvocation[]; skipped: number } {
	const parser = new TranscriptSkillParser();
	for (const line of content.split("\n")) {
		if (!line.trim()) continue;
		let row: unknown;
		try {
			row = JSON.parse(line);
		} catch {
			continue;
		}
		parser.add(row);
	}
	return parser.finish();
}
