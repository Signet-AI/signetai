import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type WorkspaceLayout, workspaceLayoutFilePath, workspaceLayoutFromContent } from "@signet/core";

function absolutePath(path: string): string {
	return resolve(path.replace(/^~(?=$|\/|\\)/, homedir()));
}

const UNRESOLVABLE_USER_PATH_CODES: ReadonlySet<unknown> = new Set([
	"ENOENT",
	"ELOOP",
	"ENOTDIR",
	"ENAMETOOLONG",
	"ERR_INVALID_ARG_VALUE",
]);

function privateRootsOf(layout: WorkspaceLayout): readonly string[] {
	return [layout.runtime, join(layout.root, ".daemon"), layout.secrets, dirname(layout.database), layout.transcripts];
}

async function unlessCode<T>(operation: () => Promise<T>, codes: ReadonlySet<unknown>): Promise<T | undefined> {
	try {
		return await operation();
	} catch (error) {
		if (error instanceof Error && codes.has(Reflect.get(error, "code"))) return undefined;
		throw error;
	}
}

const MISSING_ONLY: ReadonlySet<unknown> = new Set(["ENOENT"]);

async function canonicalRoots(
	agentsDir: string,
	rootsOf: (layout: WorkspaceLayout) => readonly string[],
): Promise<readonly string[]> {
	const content = (await unlessCode(() => readFile(workspaceLayoutFilePath(agentsDir), "utf8"), MISSING_ONLY)) ?? null;
	return Promise.all(rootsOf(workspaceLayoutFromContent(agentsDir, content)).map(canonicalRoot));
}

async function canonicalRoot(root: string): Promise<string> {
	const absolute = absolutePath(root);
	return (await unlessCode(() => realpath(absolute), MISSING_ONLY)) ?? absolute;
}

export async function resolvedPath(path: string): Promise<string> {
	const absolute = absolutePath(path.trim());
	return (await unlessCode(() => realpath(absolute), UNRESOLVABLE_USER_PATH_CODES)) ?? absolute;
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
	return isUnderRoots(realPath, agentsDir, (layout) => [
		layout.root,
		layout.data,
		layout.cache,
		layout.files,
		layout.imports,
		layout.skills,
		...privateRootsOf(layout),
	]);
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
