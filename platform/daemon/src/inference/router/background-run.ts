export const BACKGROUND_RUN_DIRECTORY = "acpx-background";
const BACKGROUND_RUN_MARK = "<signet-background-run/>";
const RECORDED_MARK = new RegExp(`(?<!\\\\)"${BACKGROUND_RUN_MARK}`);
const RECORDED_PROJECT_DIRECTORY = new RegExp(`-(?:-daemon|runtime)-${BACKGROUND_RUN_DIRECTORY}$`);

export function markBackgroundPrompt(prompt: string): string {
	return `${BACKGROUND_RUN_MARK}\n${prompt}`;
}

export function recordsBackgroundPrompt(line: string): boolean {
	return RECORDED_MARK.test(line);
}

export function isBackgroundRunDirectory(cwd: string): boolean {
	return (
		cwd
			.split(/[\\/]/)
			.filter((part) => part.length > 0)
			.at(-1) === BACKGROUND_RUN_DIRECTORY
	);
}

export function isBackgroundClaudeTranscript(path: string): boolean {
	return RECORDED_PROJECT_DIRECTORY.test(path.split(/[\\/]/).at(-2) ?? "");
}
