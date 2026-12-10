import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type WorkspaceLayout, workspaceLayoutFilePath, workspaceLayoutFromContent } from "@signet/core";

function absolutePath(path: string): string {
	return resolve(path.trim().replace(/^~(?=$|\/|\\)/, homedir()));
}

function privateRootsOf(layout: WorkspaceLayout): readonly string[] {
	return [layout.runtime, join(layout.root, ".daemon"), layout.secrets, dirname(layout.database), layout.transcripts];
}

async function unlessMissing<T>(operation: () => Promise<T>): Promise<T | undefined> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof Error && Reflect.get(error, "code") === "ENOENT") return undefined;
		throw error;
	}
}

async function canonicalRoots(
	agentsDir: string,
	rootsOf: (layout: WorkspaceLayout) => readonly string[],
): Promise<readonly string[]> {
	const content = (await unlessMissing(() => readFile(workspaceLayoutFilePath(agentsDir), "utf8"))) ?? null;
	return Promise.all(rootsOf(workspaceLayoutFromContent(agentsDir, content)).map(resolvedPath));
}

export async function resolvedPath(path: string): Promise<string> {
	const absolute = absolutePath(path);
	return (await unlessMissing(() => realpath(absolute))) ?? absolute;
}

function isWithin(path: string, parent: string): boolean {
	const rel = relative(parent, path);
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isHiddenBelow(path: string, root: string): boolean {
	return relative(root, path)
		.split(sep)
		.some((part) => part.startsWith("."));
}

async function isUnderRoots(
	realPath: string,
	agentsDir: string,
	rootsOf: (layout: WorkspaceLayout) => readonly string[],
): Promise<boolean> {
	const roots = await canonicalRoots(agentsDir, rootsOf);
	return roots.some((entry) => isWithin(realPath, entry));
}

export function isWorkspacePrivatePath(realPath: string, agentsDir: string): Promise<boolean> {
	return isUnderRoots(realPath, agentsDir, privateRootsOf);
}

export function isWorkspacePath(realPath: string, agentsDir: string): Promise<boolean> {
	return isUnderRoots(realPath, agentsDir, (layout) => [layout.root, ...privateRootsOf(layout)]);
}

export async function exposesWorkspacePrivatePath(
	root: string,
	agentsDir: string,
	options: { readonly skipsHiddenPaths: boolean },
): Promise<boolean> {
	const [target, roots] = await Promise.all([resolvedPath(root), canonicalRoots(agentsDir, privateRootsOf)]);
	return roots.some(
		(entry) =>
			isWithin(target, entry) ||
			(isWithin(entry, target) && !(options.skipsHiddenPaths && isHiddenBelow(entry, target))),
	);
}
