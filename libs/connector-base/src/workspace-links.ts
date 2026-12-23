import { existsSync, lstatSync, readdirSync, readlinkSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function workspace(dir: string): boolean {
	return existsSync(join(dir, "agent.yaml"));
}

function skills(dir: string): boolean {
	return basename(dir) === "skills" && workspace(dirname(dir));
}

function directory(path: string): boolean {
	return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

export function denied(error: unknown): boolean {
	return error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM");
}

function entries(dir: string): readonly string[] {
	if (!directory(dir)) return [];
	try {
		return readdirSync(dir);
	} catch (error) {
		if (denied(error)) return [];
		throw error;
	}
}

type Remove = (path: string) => void;

function prune(dir: string, owned: (parent: string) => boolean, keep: string | null, remove: Remove): string[] {
	const removed: string[] = [];
	for (const name of entries(dir)) {
		const path = join(dir, name);
		if (name === keep || !lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
		const target = resolve(dir, readlinkSync(path));
		if (basename(target) !== name || !owned(dirname(target)) || (existsSync(target) && !directory(target))) continue;
		remove(path);
		removed.push(path);
	}
	return removed;
}

export function removeWorkspaceLinks(home: string, remove: Remove = unlinkSync): string[] {
	return prune(home, workspace, "skills", remove);
}

export function removeSkillLinks(home: string, remove: Remove = unlinkSync): string[] {
	const inner = join(home, "skills");
	const real = lstatSync(inner, { throwIfNoEntry: false })?.isDirectory() === true;
	return [...prune(home, workspace, null, remove), ...(real ? prune(inner, skills, null, remove) : [])];
}
