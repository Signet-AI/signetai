import { existsSync, lstatSync, readdirSync, readlinkSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function workspace(dir: string): boolean {
	return existsSync(join(dir, "agent.yaml"));
}

function skills(dir: string): boolean {
	return basename(dir) === "skills" && workspace(dirname(dir));
}

function prune(dir: string, owned: (parent: string) => boolean): string[] {
	if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
	const removed: string[] = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
		const target = resolve(dir, readlinkSync(path));
		if (basename(target) !== name || !owned(dirname(target))) continue;
		unlinkSync(path);
		removed.push(path);
	}
	return removed;
}

export function removeWorkspaceLinks(home: string): string[] {
	return prune(home, workspace);
}

export function removeSkillLinks(home: string): string[] {
	return [...prune(home, workspace), ...prune(join(home, "skills"), skills)];
}
