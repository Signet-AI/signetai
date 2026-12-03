import { posix } from "node:path";

function canonicalSessionProject(value: string): string {
	const normalized = posix.normalize(value.trim().replaceAll("\\", "/"));
	return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

export function sessionProjectContains(stored: string, requested: string): boolean {
	const root = canonicalSessionProject(stored);
	const candidate = canonicalSessionProject(requested);
	if (candidate === root) return true;
	if (root === "." || candidate.startsWith("../") || candidate === "..") return false;
	return candidate.startsWith(root.endsWith("/") ? root : `${root}/`);
}
