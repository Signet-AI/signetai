import { randomUUID } from "node:crypto";
import {
	existsSync,
	linkSync,
	lstatSync,
	closeSync,
	createReadStream,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	rmdirSync,
	statSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { MAINTENANCE_CAPS, type MaintenanceClient, type PortableExportRow } from "@signet/core-binding";
import { collectExportData, serializeExportData, type ExportOptions, type ImportInput } from "./portable-files.js";

const recordFiles = ["memories.jsonl", "entities.jsonl", "relations.jsonl"] as const;

function publishExport(temporary: string, output: string): void {
	try {
		linkSync(temporary, output);
	} catch (error) {
		if (
			error instanceof Error &&
			"code" in error &&
			["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS"].includes(String(error.code))
		)
			throw Object.assign(
				new Error(
					`Cannot publish ${output}: filesystem does not support hard links required for atomic no-replace export; choose an output on a filesystem with hard-link support`,
					{ cause: error },
				),
				{ code: "EXPORT_PUBLISH_UNSUPPORTED" },
			);
		throw error;
	}
	rmSync(temporary);
}

export async function writePortableExport(
	workspace: string,
	client: MaintenanceClient,
	output: string,
	json: boolean,
	options: ExportOptions,
) {
	const files = new Map<string, number>();
	const created: string[] = [];
	const temporary = json ? `${output}.${randomUUID()}.partial` : join(output, `.manifest-${randomUUID()}.partial`);
	const existingDirectory = existsSync(output);
	if (existingDirectory && (json || !lstatSync(output).isDirectory() || readdirSync(output).length > 0))
		throw new Error(`Export destination already exists: ${output}; choose another --output path`);
	mkdirSync(dirname(output), { recursive: true });
	if (!json && !existingDirectory) mkdirSync(output, { mode: 0o700 });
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
			fd = openFile(temporary);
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
		const restartOutput = () => {
			counts.memory = 0;
			counts.entity = 0;
			counts.relation = 0;
			if (fd !== undefined) {
				closeSync(fd);
				fd = openSync(temporary, "w", 0o600);
				phase = 0;
				writeSync(fd, '{"memories.jsonl":"');
				return;
			}
			for (const [name, target] of files) {
				closeSync(target);
				files.set(name, openSync(join(output, name), "w", 0o600));
			}
		};
		const data = await collectExportData(workspace, client, options, writePage, restartOutput);
		if (fd !== undefined) {
			while (phase < 2) {
				phase++;
				writeSync(fd, `","${recordFiles[phase]}":"`);
			}
			writeSync(fd, '"');
		}
		for (const [name, content] of serializeExportData(data)) {
			if (recordFiles.some((file) => file === name) || name === "manifest.json") continue;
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
		if (fd !== undefined) {
			writeSync(fd, `,"manifest.json":${JSON.stringify(JSON.stringify(data.manifest))}}\n`);
			closeSync(fd);
			fd = undefined;
			publishExport(temporary, output);
		} else {
			for (const target of files.values()) closeSync(target);
			files.clear();
			const marker = openFile(temporary);
			try {
				writeSync(marker, JSON.stringify(data.manifest, null, 2));
			} finally {
				closeSync(marker);
			}
			publishExport(temporary, join(output, "manifest.json"));
		}
		success = true;
		return data.manifest;
	} finally {
		if (fd !== undefined) closeSync(fd);
		for (const target of files.values()) closeSync(target);
		if (!success) {
			for (const path of created) rmSync(path, { force: true });
			if (!json && !existingDirectory && readdirSync(output).length === 0) rmdirSync(output);
		}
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
	yield* splitLines(textChunks(path));
}

async function* splitLines(chunks: AsyncIterable<string>): AsyncGenerator<string> {
	let parts: string[] = [];
	let bytes = 0;
	for await (const chunk of chunks) {
		let start = 0;
		for (;;) {
			const end = chunk.indexOf("\n", start);
			const part = chunk.slice(start, end < 0 ? undefined : end);
			bytes += Buffer.byteLength(part);
			if (bytes > MAINTENANCE_CAPS.maxPortableRecordBytes) throw new Error("Portable record exceeds byte limit");
			parts.push(part);
			if (end < 0) break;
			yield parts.join("");
			parts = [];
			bytes = 0;
			start = end + 1;
		}
	}
	if (bytes > 0) yield parts.join("");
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

async function* fileMapLines(path: string, name: string): AsyncGenerator<string> {
	async function* selected() {
		let current = "";
		for await (const event of fileMapEvents(path)) {
			if (event.kind === "key") current = event.value;
			else if (event.kind === "text" && current === name) yield event.value;
		}
	}
	yield* splitLines(selected());
}

export interface PortableInputFiles {
	readonly input: ImportInput;
	metadata(): ReadonlyMap<string, string>;
	close(): void;
}

export async function openPortableInput(path: string, json: boolean): Promise<PortableInputFiles> {
	const files = new Map<string, string>();
	const metadataText = new Map<string, string>();
	let totalMetadata = 0;
	const metadataLimit = 32 * 1024 * 1024;
	const cleanup = () => {};
	try {
		if (json) {
			let name = "";
			let bytes = 0;
			let parts: string[] = [];
			for await (const event of fileMapEvents(path)) {
				if (event.kind === "key") {
					name = event.value;
					if (files.has(name) || files.size >= 10000)
						throw new Error("Duplicate bundle file or file count exceeds limit");
					files.set(name, "");
					bytes = 0;
					parts = [];
				} else if (!recordFiles.some((file) => file === name)) {
					if (event.kind === "text") {
						const size = Buffer.byteLength(event.value);
						bytes += size;
						totalMetadata += size;
						if (bytes > MAINTENANCE_CAPS.maxPortableRecordBytes)
							throw new Error("Bundle metadata file exceeds byte limit");
						if (totalMetadata > metadataLimit) throw new Error("Bundle total metadata exceeds 32 MiB limit");
						parts.push(event.value);
					} else metadataText.set(name, parts.join(""));
				}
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
		if (!files.has("manifest.json"))
			throw new Error("Incomplete portable bundle: missing manifest.json completion marker");
		const manifestPath = files.get("manifest.json");
		if (manifestPath === undefined) throw new Error("Incomplete portable bundle");
		if (!json && statSync(manifestPath).size > MAINTENANCE_CAPS.maxPortableRecordBytes)
			throw new Error("Bundle metadata exceeds byte limit");
		const input: ImportInput = {
			manifest: json ? metadataText.get("manifest.json") : readFileSync(manifestPath, "utf8"),
			skillCount: new Set(
				[...files.keys()].filter((name) => name.startsWith("skills/")).map((name) => name.split("/")[1]),
			).size,
			...Object.fromEntries(
				recordFiles.map((name) => [
					name.replace(".jsonl", ""),
					files.has(name) ? (json ? fileMapLines(path, name) : portableLines(files.get(name) ?? "")) : undefined,
				]),
			),
		};
		return {
			input,
			metadata() {
				if (json) return metadataText;
				const metadata = new Map<string, string>();
				let total = 0;
				for (const [name, target] of files) {
					if (recordFiles.some((file) => file === name)) continue;
					if (statSync(target).size > MAINTENANCE_CAPS.maxPortableRecordBytes)
						throw new Error("Bundle metadata exceeds byte limit");
					total += statSync(target).size;
					if (total > metadataLimit) throw new Error("Bundle total metadata exceeds 32 MiB limit");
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
