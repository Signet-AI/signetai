import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { chunkContent } from "@signet/core";
import type { ImportLogRunner, MaintenancePrincipal, OfflineCoreHost } from "@signet/core-binding";

export interface ImportResult {
	readonly imported: number;
	readonly skipped: number;
	readonly errors: readonly string[];
}

export const runImportLog: ImportLogRunner = async (host, input) => {
	let imported = 0;
	let skipped = 0;
	const errors: string[] = [];
	for (const [chunkOrdinal, chunk] of chunkContent(input.text, { maxTokens: 512 }).entries()) {
		try {
			const result = await host.call("offline.importLogChunk", {
				requestId: randomUUID(),
				now: new Date().toISOString(),
				principal: input.principal,
				agentId: input.agentId,
				authorUserId: input.authorUserId,
				file: input.file,
				date: input.date,
				text: chunk.text,
				sourceHash: input.sourceHash,
				chunkOrdinal,
			});
			if (result.imported) imported++;
			if (result.skipped) skipped++;
		} catch (error) {
			errors.push(
				`Failed to import chunk from ${input.file}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return { imported, skipped, failed: errors.length, errors };
};

export async function importMemoryLogs(
	basePath: string,
	host: OfflineCoreHost,
	identity: {
		readonly agentId: string;
		readonly authorUserId: string | null;
		readonly principal: MaintenancePrincipal;
	},
): Promise<ImportResult> {
	const errors: string[] = [];
	const result = { imported: 0, skipped: 0, errors };
	const memoryDir = join(basePath, "memory");
	if (!existsSync(memoryDir)) {
		result.errors.push(`Memory directory not found: ${memoryDir}`);
		return result;
	}
	let files: string[];
	try {
		files = readdirSync(memoryDir).filter((file) => file.endsWith(".md") && !file.startsWith("TEMPLATE"));
	} catch (error) {
		result.errors.push(`Failed to read memory directory: ${error instanceof Error ? error.message : String(error)}`);
		return result;
	}
	for (const file of files) {
		const match = /^(\d{4}-\d{2}-\d{2})\.md$/.exec(file);
		const date = match?.[1];
		if (!date) {
			result.skipped++;
			result.errors.push(`Invalid filename format (expected YYYY-MM-DD.md): ${file}`);
			continue;
		}
		let text: string;
		try {
			text = readFileSync(join(memoryDir, file), "utf-8");
		} catch (error) {
			result.errors.push(`Failed to read file ${file}: ${error instanceof Error ? error.message : String(error)}`);
			result.skipped++;
			continue;
		}
		if (!text.trim()) {
			result.skipped++;
			continue;
		}
		const imported = await runImportLog(host, {
			...identity,
			file,
			date,
			text,
			sourceHash: createHash("sha256").update(text).digest("hex"),
		});
		result.imported += imported.imported;
		result.skipped += imported.skipped;
		result.errors.push(...imported.errors);
	}
	return result;
}
