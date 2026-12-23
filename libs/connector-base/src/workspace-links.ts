import { existsSync, lstatSync, readdirSync, readlinkSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { SymlinkResult } from "@signet/core";

function workspace(dir: string): boolean {
	return existsSync(join(dir, "agent.yaml"));
}

function skills(dir: string): boolean {
	return basename(dir) === "skills" && workspace(dirname(dir));
}

function directory(path: string): boolean {
	return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function denied(error: unknown): boolean {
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

function link(target: string, path: string, result: SymlinkResult): void {
	try {
		symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
		result.created.push(path);
	} catch (e) {
		result.errors.push({ path, error: e instanceof Error ? e.message : String(e) });
	}
}

function prune(dir: string, owned: (parent: string) => boolean, keep: string | null): string[] {
	const removed: string[] = [];
	for (const name of entries(dir)) {
		const path = join(dir, name);
		if (name === keep || !lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) continue;
		const target = resolve(dir, readlinkSync(path));
		if (basename(target) !== name || !owned(dirname(target)) || !directory(target)) continue;
		unlinkSync(path);
		removed.push(path);
	}
	return removed;
}

export function removeWorkspaceLinks(home: string): string[] {
	return prune(home, workspace, "skills");
}

export function removeSkillLinks(home: string): string[] {
	const inner = join(home, "skills");
	const real = lstatSync(inner, { throwIfNoEntry: false })?.isDirectory() === true;
	return [...prune(home, workspace, null), ...(real ? prune(inner, skills, null) : [])];
}

function points(path: string): string | null {
	if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
	return resolve(dirname(path), readlinkSync(path));
}

export function linkSkills(basePath: string, home: string): SymlinkResult {
	const result: SymlinkResult = { created: [], skipped: [], errors: [] };
	const source = resolve(basePath, "skills");
	const target = join(home, "skills");
	if (!directory(source)) return result;
	const linked = points(target);
	if (linked !== null && linked !== source && skills(linked)) unlinkSync(target);
	const current = lstatSync(target, { throwIfNoEntry: false });
	if (!current) {
		link(source, target, result);
		return result;
	}
	if (!current.isDirectory()) {
		result.skipped.push(target);
		return result;
	}
	prune(target, (dir) => dir !== source && skills(dir), null);
	for (const name of entries(source)) {
		const path = join(target, name);
		if (!directory(join(source, name)) || lstatSync(path, { throwIfNoEntry: false })) continue;
		link(join(source, name), path, result);
	}
	return result;
}
