import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fchmodSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import { attempt } from "./attempt";
export function parseSimpleYaml(text: string): Record<string, unknown> {
	try {
		const parsed = YAML.parse(text);
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function isYamlRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function yamlProblemAt(text: string, kind: string, offset: number): string {
	const lines = text.slice(0, offset).split("\n");
	return `invalid YAML syntax: ${kind} at line ${lines.length}, column ${(lines.at(-1)?.length ?? 0) + 1}`;
}

function describeYamlIssue(text: string, issue: YAML.YAMLError): string {
	return yamlProblemAt(text, issue.code.toLowerCase().replaceAll("_", " "), issue.pos[0]);
}

export function findYamlProblem(document: YAML.Document.Parsed, text: string): string | null {
	const error = document.errors[0];
	if (error) return describeYamlIssue(text, error);
	let problem: string | null = null;
	YAML.visit(document, {
		Alias(_, alias) {
			if (alias.resolve(document)) return undefined;
			problem = yamlProblemAt(text, "unresolved alias", alias.range?.[0] ?? 0);
			return YAML.visit.BREAK;
		},
	});
	return problem;
}

export function parseRuntimeYaml(text: string): Record<string, unknown> {
	const document = YAML.parseDocument(text, { logLevel: "silent", prettyErrors: false });
	const warning = document.warnings[0];
	const problem = findYamlProblem(document, text) ?? (warning ? describeYamlIssue(text, warning) : null);
	if (problem !== null) throw new Error(problem);
	let parsed: unknown;
	try {
		parsed = document.toJS();
	} catch {
		throw new Error("invalid YAML syntax");
	}
	if (!isYamlRecord(parsed)) {
		throw new Error("top-level document must be a mapping");
	}
	return parsed;
}
export function parseYamlDocument(text: string): unknown {
	const document = YAML.parseDocument(text, { prettyErrors: false });
	const problem = findYamlProblem(document, text);
	if (problem !== null) throw new Error(problem);
	return document.toJS();
}
export function stringifyYamlDocument(value: unknown): string {
	return YAML.stringify(value);
}
export function formatYaml(obj: Record<string, unknown>, _indent = 0): string {
	return YAML.stringify(obj, {
		indent: 2,
		simpleKeys: true,
	});
}

function setDifferences(document: YAML.Document, path: readonly string[], current: unknown, desired: unknown): void {
	if (isDeepStrictEqual(current, desired)) return;
	if (isYamlRecord(current) && isYamlRecord(desired)) {
		for (const [key, value] of Object.entries(desired)) setDifferences(document, [...path, key], current[key], value);
	} else {
		document.setIn(path, desired);
	}
}

function countYamlComments(text: string): number {
	return [...new YAML.Lexer().lex(text)].filter((token) => token.startsWith("#")).length;
}

export function updateYamlText(
	text: string,
	desired: Record<string, unknown>,
): { readonly text: string; readonly commentsLost: boolean } {
	const rewritten = formatYaml(desired);
	const edited = attempt(() => {
		const document = YAML.parseDocument(text, { prettyErrors: false });
		setDifferences(document, [], parseRuntimeYaml(text), desired);
		const printed = document.toString({ lineWidth: 0 });
		const next = text.includes("\r\n") ? printed.replace(/\r?\n/g, "\r\n") : printed;
		return isDeepStrictEqual(parseRuntimeYaml(next), parseRuntimeYaml(rewritten)) ? next : undefined;
	});
	const next = edited ?? rewritten;
	return { text: next, commentsLost: countYamlComments(next) < countYamlComments(text) };
}

export interface YamlConfigEditor {
	get(path: readonly string[]): unknown;
	set(path: readonly string[], value: unknown): void;
	delete(path: readonly string[]): void;
}

export function editYamlConfigFile(file: string, edit: (editor: YamlConfigEditor) => void): void {
	const target = realpathSync(file);
	const lock = `${target}.lock`;
	let descriptor: number;
	try {
		descriptor = openSync(lock, "wx", 0o600);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") {
			throw new Error(
				`${file} is already being edited or an interrupted edit left ${lock}; confirm no edit is running before removing that lock`,
			);
		}
		throw error;
	}
	const temporary = `${target}.${randomUUID()}.tmp`;
	const backup = `${temporary}.bak`;
	const ownsLock = (): boolean => {
		try {
			const held = fstatSync(descriptor);
			const current = lstatSync(lock);
			return current.isFile() && held.dev === current.dev && held.ino === current.ino;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
			throw error;
		}
	};
	const requireLock = (): void => {
		if (!ownsLock()) throw new Error(`${file} edit lock lost; retry the config edit`);
	};
	try {
		const source = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		let text: string;
		let mode: number;
		try {
			mode = fstatSync(source).mode & 0o777;
			text = readFileSync(source, "utf8");
		} finally {
			closeSync(source);
		}
		const document = YAML.parseDocument(text, { prettyErrors: false });
		const problem = findYamlProblem(document, text);
		if (problem !== null) throw new Error(`${file} is not valid YAML (${problem}); fix it first`);
		if (document.contents !== null && !YAML.isMap(document.contents)) {
			throw new Error(`${file} must contain a mapping at the top level`);
		}
		edit({
			get: (path) => {
				const value = document.getIn(path);
				return YAML.isNode(value) ? value.toJSON() : value;
			},
			set: (path, value) => document.setIn(path, value),
			delete: (path) => {
				document.deleteIn(path);
			},
		});
		requireLock();
		const next = document.toString();
		if (next === text) return;
		writeConfigReplacement(backup, text, mode);
		writeConfigReplacement(temporary, next, mode);
		if (realpathSync(file) !== target || readFileSync(target, "utf8") !== text) {
			throw new Error(`${file} changed while being edited; retry the config edit`);
		}
		requireLock();
		renameSync(backup, `${target}.bak`);
		requireLock();
		renameSync(temporary, target);
	} finally {
		try {
			rmSync(temporary, { force: true });
			rmSync(backup, { force: true });
		} finally {
			try {
				if (ownsLock()) rmSync(lock, { force: true });
			} finally {
				closeSync(descriptor);
			}
		}
	}
}

function writeConfigReplacement(path: string, text: string, mode: number): void {
	const descriptor = openSync(path, "wx", 0o600);
	try {
		writeFileSync(descriptor, text);
		fchmodSync(descriptor, mode);
		fsyncSync(descriptor);
	} finally {
		closeSync(descriptor);
	}
}
