export function variedTurns(turns: number, bytes: number, seed = 5): string[] {
	let state = seed;
	const random = () => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
	return Array.from({ length: turns }, (_, i) => {
		const words: string[] = [];
		for (let size = 0; size < bytes; size += (words.at(-1)?.length ?? 0) + 1)
			words.push(`w${Math.floor(30_000 ** random()).toString(36)}`);
		return `${i % 2 ? "Assistant" : "User"}: ${words.join(" ")}`;
	});
}

export const TURN_INDEX_TABLES =
	"SELECT name FROM sqlite_schema WHERE type='table' AND (name GLOB 'session_transcript_turns_fts__admission_*_data' OR name GLOB 'session_transcript_turns_fts__admission_*_idx')";
export const wordInTable = (name: string) =>
	`SELECT 1 FROM ${name} WHERE instr(${name.endsWith("_data") ? "block" : "term"},CAST(? AS BLOB))>0 LIMIT 1`;
