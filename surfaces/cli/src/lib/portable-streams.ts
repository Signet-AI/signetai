import {
	closeSync,
	createReadStream,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { MAINTENANCE_CAPS, type MaintenanceClient, type PortableExportRow } from "@signet/core-binding";
import { collectExportData, serializeExportData, type ExportOptions, type ImportInput } from "./portable-files.js";

const recordFiles = ["memories.jsonl", "entities.jsonl", "relations.jsonl"] as const;

export async function writePortableExport(
	workspace: string,
	client: MaintenanceClient,
	output: string,
	json: boolean,
	options: ExportOptions,
) {
	const files = new Map<string, number>();
	const created: string[] = [];
	const counts = { memory: 0, entity: 0, relation: 0 };
	let fd: number | undefined;
	let phase = 0;
	let success = false;
	const openFile = (name: string) => {
		mkdirSync(dirname(name), { recursive: true });
		const opened = openSync(name, "wx", 0o600);
		created.push(name);
		return opened;
	};
	try {
		if (json) {
			fd = openFile(output);
			writeSync(fd, '{"memories.jsonl":"');
		} else {
			for (const name of recordFiles) files.set(name, openFile(join(output, name)));
		}
		const writePage = (rows: readonly PortableExportRow[]) => {
			for (const [index, kind] of (["memory", "entity", "relation"] as const).entries()) {
				const selected = rows.filter((row) => row.kind === kind);
				if (selected.length === 0) continue;
				const text = `${counts[kind] > 0 ? "\n" : ""}${selected.map((row) => JSON.stringify(row.row)).join("\n")}`;
				counts[kind] += selected.length;
				if (fd !== undefined) {
					while (phase < index) {
						phase++;
						writeSync(fd, `","${recordFiles[phase]}":"`);
					}
					writeSync(fd, JSON.stringify(text).slice(1, -1));
				} else {
					const target = files.get(recordFiles[index] ?? "");
					if (target === undefined) throw new Error("Export output is not open");
					writeSync(target, text);
				}
			}
		};
		const data = await collectExportData(workspace, client, options, writePage);
		if (fd !== undefined) {
			while (phase < 2) {
				phase++;
				writeSync(fd, `","${recordFiles[phase]}":"`);
			}
			writeSync(fd, '"');
		}
		for (const [name, content] of serializeExportData(data)) {
			if (recordFiles.some((file) => file === name)) continue;
			if (fd !== undefined) writeSync(fd, `,${JSON.stringify(name)}:${JSON.stringify(content)}`);
			else {
				const target = openFile(join(output, name));
				try {
					writeSync(target, content);
				} finally {
					closeSync(target);
				}
			}
		}
		if (fd !== undefined) writeSync(fd, "}\n");
		success = true;
		return data.manifest;
	} finally {
		if (fd !== undefined) closeSync(fd);
		for (const target of files.values()) closeSync(target);
		if (!success) for (const path of created) rmSync(path, { force: true });
	}
}

async function* textChunks(path: string): AsyncGenerator<string> {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	for await (const chunk of createReadStream(path, { highWaterMark: 65536 })) {
		if (!(chunk instanceof Uint8Array)) throw new Error("Expected bundle bytes");
		yield decoder.decode(chunk, { stream: true });
	}
	const tail = decoder.decode();
	if (tail) yield tail;
}

export async function* portableLines(path: string): AsyncGenerator<string> {
	let pending = "";
	for await (const chunk of textChunks(path)) {
		pending += chunk;
		let start = 0;
		for (;;) {
			const end = pending.indexOf("\n", start);
			if (end < 0) break;
			const line = pending.slice(start, end);
			if (Buffer.byteLength(line) > MAINTENANCE_CAPS.maxPortableRecordBytes)
				throw new Error("Portable record exceeds byte limit");
			yield line;
			start = end + 1;
		}
		pending = pending.slice(start);
		if (Buffer.byteLength(pending) > MAINTENANCE_CAPS.maxPortableRecordBytes)
			throw new Error("Portable record exceeds byte limit");
	}
	if (pending) yield pending;
}

type StringEvent = { readonly kind: "key" | "text" | "end"; readonly value: string };
async function* fileMapEvents(path: string): AsyncGenerator<StringEvent> {
	let state: "start" | "keyOrEnd" | "key" | "colon" | "value" | "commaOrEnd" | "done" = "start";
	let string: "key" | "text" | undefined;
	let raw = "";
	let escaped = false;
	let unicode = 0;
	for await (const chunk of textChunks(path)) {
		for (const char of chunk) {
			if (string !== undefined) {
				if (char === '"' && !escaped && unicode === 0) {
					const value: unknown = JSON.parse(`"${raw}"`);
					if (typeof value !== "string") throw new Error("Bundle must contain text");
					yield { kind: string, value };
					if (string === "text") yield { kind: "end", value: "" };
					state = string === "key" ? "colon" : "commaOrEnd";
					string = undefined;
					raw = "";
					continue;
				}
				raw += char;
				if (unicode > 0) unicode--;
				else if (escaped) {
					unicode = char === "u" ? 4 : 0;
					escaped = false;
				} else if (char === "\\") escaped = true;
				if (string === "key" && raw.length > 4096) throw new Error("Bundle file name exceeds limit");
				if (string === "text" && raw.length >= 65536 && !escaped && unicode === 0) {
					const value: unknown = JSON.parse(`"${raw}"`);
					if (typeof value !== "string") throw new Error("Bundle must contain text");
					const last = value.charCodeAt(value.length - 1);
					if (last >= 0xd800 && last <= 0xdbff) continue;
					yield { kind: "text", value };
					raw = "";
				}
				continue;
			}
			if (/\s/.test(char)) continue;
			if (state === "start" && char === "{") state = "keyOrEnd";
			else if ((state === "keyOrEnd" || state === "key") && char === '"') string = "key";
			else if (state === "colon" && char === ":") state = "value";
			else if (state === "value" && char === '"') string = "text";
			else if (state === "commaOrEnd" && char === ",") state = "key";
			else if ((state === "keyOrEnd" || state === "commaOrEnd") && char === "}") state = "done";
			else throw new Error("Bundle must be a JSON file map containing text");
		}
	}
	if (string !== undefined || state !== "done") throw new Error("Incomplete JSON bundle file map");
}

export interface PortableInputFiles {
	readonly input: ImportInput;
	metadata(): ReadonlyMap<string, string>;
	close(): void;
}

export async function openPortableInput(path: string, json: boolean): Promise<PortableInputFiles> {
	const files = new Map<string, string>();
	let scratch: string | undefined;
	const cleanup = () => {
		if (scratch) rmSync(scratch, { recursive: true, force: true });
	};
	try {
		if (json) {
			scratch = mkdtempSync(join(tmpdir(), "signet-bundle-"));
			let fd: number | undefined;
			let name = "";
			let bytes = 0;
			try {
				for await (const event of fileMapEvents(path)) {
					if (event.kind === "key") {
						name = event.value;
						if (files.has(name) || files.size >= 10000)
							throw new Error("Duplicate bundle file or file count exceeds limit");
						const target = join(scratch, String(files.size));
						files.set(name, target);
						bytes = 0;
						fd = openSync(target, "wx", 0o600);
					} else if (event.kind === "text") {
						bytes += Buffer.byteLength(event.value);
						if (!recordFiles.some((file) => file === name) && bytes > MAINTENANCE_CAPS.maxPortableRecordBytes)
							throw new Error("Bundle metadata file exceeds byte limit");
						if (fd === undefined) throw new Error("Bundle file is not open");
						writeSync(fd, event.value);
					} else if (fd !== undefined) {
						closeSync(fd);
						fd = undefined;
					}
				}
			} finally {
				if (fd !== undefined) closeSync(fd);
			}
		} else {
			const visit = (dir: string, prefix: string, depth: number) => {
				if (depth > 64) throw new Error("Bundle directory nesting exceeds limit");
				for (const entry of readdirSync(dir, { withFileTypes: true })) {
					if (entry.isSymbolicLink()) throw new Error("Bundle contains a symbolic link");
					const name = prefix ? `${prefix}/${entry.name}` : entry.name;
					const target = join(dir, entry.name);
					if (entry.isDirectory()) visit(target, name, depth + 1);
					else if (entry.isFile()) {
						if (files.size >= 10000) throw new Error("Bundle file count exceeds limit");
						files.set(name, target);
					} else throw new Error("Bundle contains a nonregular file");
				}
			};
			visit(path, "", 0);
		}
		const input: ImportInput = Object.fromEntries(
			recordFiles.map((name) => [
				name.replace(".jsonl", ""),
				files.has(name) ? portableLines(files.get(name) ?? "") : undefined,
			]),
		);
		return {
			input,
			metadata() {
				const metadata = new Map<string, string>();
				for (const [name, target] of files) {
					if (recordFiles.some((file) => file === name)) continue;
					if (statSync(target).size > MAINTENANCE_CAPS.maxPortableRecordBytes)
						throw new Error("Bundle metadata exceeds byte limit");
					const fd = openSync(target, "r");
					try {
						const text = readFileSync(fd, "utf8");
						if (Buffer.byteLength(text) > MAINTENANCE_CAPS.maxPortableRecordBytes)
							throw new Error("Bundle metadata exceeds byte limit");
						metadata.set(name, text);
					} finally {
						closeSync(fd);
					}
				}
				return metadata;
			},
			close: cleanup,
		};
	} catch (error) {
		cleanup();
		throw error;
	}
}
