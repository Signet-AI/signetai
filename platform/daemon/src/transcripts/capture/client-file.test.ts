import { attempt } from "@signet/core";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	type PathLike,
	appendFileSync,
	readFileSync,
	chmodSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { type FileHandle, open } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	CLIENT_TRANSCRIPT_CHUNK_BYTES,
	CLIENT_TRANSCRIPT_MAX_LINE_BYTES,
	ClientTranscriptRefusedError,
	isPermanentTranscriptRefusal,
	type ClientTranscriptRefusal,
	isNetworkTranscriptPath,
	readClientTranscriptFile,
	statClientTranscriptFile,
	transcriptFileErrorRefusal,
	walkedPathRefusal,
	withClientTranscriptChunks,
} from "./client-file";

const CLAUDE_LINE = '{"type":"user","sessionId":"s1","message":{"role":"user","content":"hi"}}';

interface HandleRead {
	read(
		this: FileHandle,
		buffer: Buffer,
		offset: number,
		length: number,
		position: number,
	): Promise<{ bytesRead: number; buffer: Buffer }>;
}

interface HandleReadFile {
	readFile(this: FileHandle): Promise<Buffer>;
}

let dir = "";
let agentsDir = "";

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "signet-client-transcript-")));
	agentsDir = join(dir, ".agents");
	mkdirSync(agentsDir, { recursive: true });
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

async function refusal(promise: Promise<unknown>): Promise<ClientTranscriptRefusal> {
	const error = await promise.then(
		() => undefined,
		(reason: unknown) => reason,
	);
	if (!(error instanceof ClientTranscriptRefusedError)) throw new Error(`expected a refusal, got ${String(error)}`);
	return error.code;
}

function file(name: string, content: string): string {
	const path = join(dir, name);
	writeFileSync(path, content);
	return path;
}

describe("readClientTranscriptFile", () => {
	it("refuses a relative path", async () => {
		expect(await refusal(readClientTranscriptFile("transcript.jsonl", { agentsDir: [agentsDir] }))).toBe(
			"not_absolute",
		);
	});

	it("refuses a .txt file", async () => {
		const path = file("transcript.txt", `${CLAUDE_LINE}\n`);
		expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("unsupported_format");
	});

	it("refuses a .jsonl symlink to a .txt file", async () => {
		const target = file("notes.txt", `${CLAUDE_LINE}\n`);
		const link = join(dir, "link.jsonl");
		symlinkSync(target, link);
		expect(await refusal(readClientTranscriptFile(link, { agentsDir: [agentsDir] }))).toBe("unsupported_format");
	});

	it("accepts a .jsonl symlink to a .jsonl file", async () => {
		const target = file("real.jsonl", `${CLAUDE_LINE}\n`);
		const link = join(dir, "link.jsonl");
		symlinkSync(target, link);
		const result = await readClientTranscriptFile(link, { agentsDir: [agentsDir] });
		expect(result.realPath).toBe(target);
		expect(result.content).toBe(`${CLAUDE_LINE}\n`);
	});

	it("refuses a directory named x.jsonl", async () => {
		const path = join(dir, "x.jsonl");
		mkdirSync(path);
		expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_regular_file");
	});

	it.skipIf(process.platform === "win32")("refuses a FIFO named x.jsonl without blocking", async () => {
		const path = join(dir, "x.jsonl");
		const made = Bun.spawnSync(["mkfifo", path]);
		expect(made.exitCode).toBe(0);
		expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_regular_file");
	});

	it.skipIf(process.platform === "win32")("refuses a socket named x.jsonl", async () => {
		const socketDir = realpathSync(mkdtempSync(join("/tmp", "signet-sock-")));
		const path = join(socketDir, "x.jsonl");
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(path, resolve));
		try {
			expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_regular_file");
			expect(await refusal(statClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_regular_file");
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(socketDir, { recursive: true, force: true });
		}
	});

	it("refuses a .jsonl name longer than the file system allows", async () => {
		const path = join(dir, `${"a".repeat(300)}.jsonl`);
		expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_regular_file");
	});

	it("refuses a file over maxBytes", async () => {
		const path = file("big.jsonl", "{}\n".padEnd(17, " "));
		expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir], maxBytes: 16 }))).toBe("too_large");
	});

	for (const phase of ["first-line scan", "bounded read"]) {
		it(`refuses a file that grows past maxBytes during the ${phase}`, async () => {
			const content = `${CLAUDE_LINE}\n`;
			const path = file("growing-limit.jsonl", content);
			const probe = await open(path, "r");
			const proto: HandleRead = Object.getPrototypeOf(probe);
			await probe.close();
			const original = proto.read;
			let grown = false;
			const read = spyOn(proto, "read").mockImplementation(async function (
				this: FileHandle,
				buffer,
				offset,
				length,
				position,
			) {
				const result = await original.call(this, buffer, offset, length, position);
				if (!grown && (phase === "first-line scan" || result.bytesRead === 0)) {
					grown = true;
					appendFileSync(path, " ");
				}
				return result;
			});
			try {
				expect(
					await refusal(
						readClientTranscriptFile(path, { agentsDir: [agentsDir], maxBytes: Buffer.byteLength(content) }),
					),
				).toBe("too_large");
			} finally {
				read.mockRestore();
			}
		});
	}

	it("reads a small file under a large maxBytes", async () => {
		const content = `${CLAUDE_LINE}\n`;
		const path = file("small.jsonl", content);
		const result = await readClientTranscriptFile(path, { agentsDir: [agentsDir], maxBytes: 50 * 1024 * 1024 });
		expect(result.content).toBe(content);
	});

	it("reads a file of exactly maxBytes", async () => {
		const content = `${CLAUDE_LINE}\n`;
		const path = file("exact.jsonl", content);
		const result = await readClientTranscriptFile(path, {
			agentsDir: [agentsDir],
			maxBytes: Buffer.byteLength(content),
		});
		expect(result.content).toBe(content);
	});

	it("reads any size when maxBytes is unset", async () => {
		const line = `${JSON.stringify({ type: "user", text: "x".repeat(1000) })}\n`;
		const content = line.repeat(Math.ceil((3 * 1024 * 1024) / line.length));
		const path = file("large.jsonl", content);
		const result = await readClientTranscriptFile(path, { agentsDir: [agentsDir] });
		expect(result.content.length).toBe(content.length);
	});

	it("refuses a .jsonl whose first line is not a JSON object", async () => {
		const key = file("key.jsonl", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n");
		const array = file("array.jsonl", "[1,2]\n");
		expect(await refusal(readClientTranscriptFile(key, { agentsDir: [agentsDir] }))).toBe("not_transcript");
		expect(await refusal(readClientTranscriptFile(array, { agentsDir: [agentsDir] }))).toBe("not_transcript");
	});

	it("refuses a .jsonl inside the workspace private dirs", async () => {
		const secrets = join(agentsDir, ".secrets");
		mkdirSync(secrets, { recursive: true });
		const path = join(secrets, "x.jsonl");
		writeFileSync(path, `${CLAUDE_LINE}\n`);
		expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("workspace_path");
	});

	it("refuses a .jsonl symlink to a file inside the workspace private dirs", async () => {
		const secrets = join(agentsDir, ".secrets");
		mkdirSync(secrets, { recursive: true });
		const target = join(secrets, "x.jsonl");
		writeFileSync(target, `${CLAUDE_LINE}\n`);
		const link = join(dir, "outside.jsonl");
		symlinkSync(target, link);
		expect(await refusal(readClientTranscriptFile(link, { agentsDir: [agentsDir] }))).toBe("workspace_path");
		expect(await refusal(statClientTranscriptFile(link, { agentsDir: [agentsDir] }))).toBe("workspace_path");
	});

	it("refuses private files when agentsDir is not canonical", async () => {
		const secrets = join(agentsDir, ".secrets");
		mkdirSync(secrets, { recursive: true });
		const path = join(secrets, "x.jsonl");
		writeFileSync(path, `${CLAUDE_LINE}\n`);
		const aliasDir = join(dir, "alias");
		symlinkSync(agentsDir, aliasDir);
		const spellings = [`${dir}/./.agents`, `${agentsDir}/memory/..`, `${agentsDir}/`, aliasDir];
		for (const spelling of spellings) {
			expect(await refusal(readClientTranscriptFile(path, { agentsDir: [spelling] }))).toBe("workspace_path");
			expect(
				await refusal(readClientTranscriptFile(join(aliasDir, ".secrets", "x.jsonl"), { agentsDir: [spelling] })),
			).toBe("workspace_path");
		}
	});

	it("refuses a .jsonl anywhere inside the workspace", async () => {
		const path = join(agentsDir, "agents", "a", "x.jsonl");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${CLAUDE_LINE}\n`);
		const link = join(dir, "outside.jsonl");
		symlinkSync(path, link);
		expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("workspace_path");
		expect(await refusal(statClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("workspace_path");
		expect(await refusal(readClientTranscriptFile(link, { agentsDir: [agentsDir] }))).toBe("workspace_path");
	});

	it("refuses a .jsonl whose parent is a regular file", async () => {
		const parent = file("file.txt", "x");
		expect(await refusal(readClientTranscriptFile(join(parent, "x.jsonl"), { agentsDir: [agentsDir] }))).toBe(
			"not_regular_file",
		);
	});

	it("reads a hard-linked file and reports its link count", async () => {
		const content = `${CLAUDE_LINE}\n`;
		const target = file("target.jsonl", content);
		const link = join(dir, "linked.jsonl");
		linkSync(target, link);
		const result = await readClientTranscriptFile(link, { agentsDir: [agentsDir] });
		expect(result.content).toBe(content);
		expect(result.links).toBe(2);
		expect((await statClientTranscriptFile(link, { agentsDir: [agentsDir] })).links).toBe(2);
	});

	it("reports the size after the read from the open handle", async () => {
		const content = `${CLAUDE_LINE}\n`;
		const path = file("growing.jsonl", content);
		const probe = await open(path, "r");
		const proto: HandleRead = Object.getPrototypeOf(probe);
		await probe.close();
		const original = proto.read;
		const read = spyOn(proto, "read").mockImplementation(async function (
			this: FileHandle,
			buffer,
			offset,
			length,
			position,
		) {
			const bytes = await original.call(this, buffer, offset, length, position);
			if (bytes.bytesRead === 0) appendFileSync(path, content);
			return bytes;
		});
		try {
			const result = await readClientTranscriptFile(path, { agentsDir: [agentsDir] });
			expect(result.content).toBe(content);
			expect(result.sizeBytes).toBe(Buffer.byteLength(content));
			expect(result.afterRead.sizeBytes).toBe(Buffer.byteLength(content) * 2);
			expect(result.afterRead.mtimeMs).toBe(statSync(path).mtimeMs);
			expect(result.changed).toBe(true);
		} finally {
			read.mockRestore();
		}
	});

	it("reports a change when the read returns fewer bytes than the file holds", async () => {
		const content = `${CLAUDE_LINE}\n${CLAUDE_LINE}\n`;
		const path = file("short.jsonl", content);
		const probe = await open(path, "r");
		const proto: HandleRead = Object.getPrototypeOf(probe);
		await probe.close();
		const original = proto.read;
		let checked = false;
		const read = spyOn(proto, "read").mockImplementation(async function (
			this: FileHandle,
			buffer,
			offset,
			length,
			position,
		) {
			const limit = CLAUDE_LINE.length + 1 - position;
			if (checked && limit <= 0) return { bytesRead: 0, buffer };
			const bytes = await original.call(this, buffer, offset, checked ? Math.min(length, limit) : length, position);
			checked = true;
			return bytes;
		});
		try {
			const result = await readClientTranscriptFile(path, { agentsDir: [agentsDir] });
			expect(result.sizeBytes).toBe(result.afterRead.sizeBytes);
			expect(result.changed).toBe(true);
		} finally {
			read.mockRestore();
		}
	});

	it("refuses invalid first-line bytes returned after the initial scan", async () => {
		const path = file("rewritten.jsonl", `${CLAUDE_LINE}\n`);
		const probe = await open(path, "r");
		const proto: HandleRead = Object.getPrototypeOf(probe);
		await probe.close();
		const original = proto.read;
		let checked = false;
		const read = spyOn(proto, "read").mockImplementation(async function (
			this: FileHandle,
			buffer,
			offset,
			length,
			position,
		) {
			const result = await original.call(this, buffer, offset, length, position);
			if (checked) buffer.fill(0x78, offset, offset + result.bytesRead);
			checked = true;
			return result;
		});
		try {
			expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_transcript");
		} finally {
			read.mockRestore();
		}
	});

	it.each([
		{ name: "55 MiB", bytes: 55 * 1024 * 1024, refused: null },
		{ name: "exactly the largest size", bytes: CLIENT_TRANSCRIPT_MAX_LINE_BYTES, refused: null },
		{ name: "one byte more", bytes: CLIENT_TRANSCRIPT_MAX_LINE_BYTES + 1, refused: "too_large" },
		{
			name: "the largest size after a blank line",
			bytes: CLIENT_TRANSCRIPT_MAX_LINE_BYTES,
			refused: null,
			blank: "\n",
		},
		{
			name: "the largest size after many blank lines",
			bytes: CLIENT_TRANSCRIPT_MAX_LINE_BYTES,
			refused: null,
			blank: "\n".repeat(300_000),
		},
		{
			name: "the largest size with LF after blank lines",
			bytes: CLIENT_TRANSCRIPT_MAX_LINE_BYTES,
			refused: null,
			blank: "\n\n",
			end: "\n",
		},
		{
			name: "one byte more after a blank line",
			bytes: CLIENT_TRANSCRIPT_MAX_LINE_BYTES + 1,
			refused: "too_large",
			blank: "\n",
		},
	])("checks a first line of $name for capture", async ({ bytes, refused, blank = "", end = "\r\n" }) => {
		const line = `{"text":"${"a".repeat(bytes - '{"text":""}'.length)}"}`;
		const path = file("first.jsonl", `${blank}${line}${end}${CLAUDE_LINE}\n`);
		let read = 0;
		const captured = withClientTranscriptChunks(path, { agentsDir: [agentsDir] }, (_, chunks) =>
			chunks((chunk) => {
				read += chunk.length;
			}),
		);
		if (refused) await expect(captured).rejects.toMatchObject({ code: refused });
		else {
			await captured;
			expect(read).toBe(blank.length + bytes + end.length + CLAUDE_LINE.length + 1);
		}
	});

	it("stops checking a long first line when the read is cancelled and closes the file", async () => {
		const path = file("long.jsonl", `${JSON.stringify({ text: "a".repeat(4 * CLIENT_TRANSCRIPT_CHUNK_BYTES) })}\n`);
		const probe = await open(path, "r");
		const proto: HandleRead & { close(): Promise<void> } = Object.getPrototypeOf(probe);
		await probe.close();
		const original = proto.read;
		const close = spyOn(proto, "close");
		const controller = new AbortController();
		let reads = 0;
		const read = spyOn(proto, "read").mockImplementation(async function (
			this: FileHandle,
			buffer,
			offset,
			length,
			position,
		) {
			reads++;
			controller.abort(new Error("stop requested"));
			return original.call(this, buffer, offset, length, position);
		});
		try {
			await expect(
				withClientTranscriptChunks(path, { agentsDir: [agentsDir] }, async () => "read", { signal: controller.signal }),
			).rejects.toThrow("stop requested");
			expect(reads).toBe(1);
			expect(close).toHaveBeenCalledTimes(1);
		} finally {
			read.mockRestore();
			close.mockRestore();
		}
	});

	it("reports no change for a file that stays the same", async () => {
		const path = file("same.jsonl", `${CLAUDE_LINE}\n`);
		expect((await readClientTranscriptFile(path, { agentsDir: [agentsDir] })).changed).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"leaves a file retryable when the workspace layout cannot be checked",
		async () => {
			const path = file("outside.jsonl", `${CLAUDE_LINE}\n`);
			writeFileSync(join(agentsDir, "workspace-layout.json"), JSON.stringify({ version: 2 }));
			chmodSync(agentsDir, 0o000);
			try {
				if (attempt(() => statSync(join(agentsDir, "workspace-layout.json"))) !== undefined) return;
				const error = await readClientTranscriptFile(path, { agentsDir: [agentsDir] }).then(
					() => undefined,
					(reason: unknown) => reason,
				);
				expect(error).toBeInstanceOf(Error);
				expect(isPermanentTranscriptRefusal(error)).toBe(false);
			} finally {
				chmodSync(agentsDir, 0o700);
			}
		},
	);

	it.skipIf(process.platform === "win32")("leaves a file retryable when the layout file is unreadable", async () => {
		const path = file("outside-layout.jsonl", `${CLAUDE_LINE}\n`);
		const layout = join(agentsDir, "workspace-layout.json");
		writeFileSync(layout, JSON.stringify({ version: 2 }));
		chmodSync(layout, 0o000);
		try {
			if (attempt(() => readFileSync(layout)) !== undefined) return;
			for (const check of [readClientTranscriptFile, statClientTranscriptFile]) {
				const error = await check(path, { agentsDir: [agentsDir] }).then(
					() => undefined,
					(reason: unknown) => reason,
				);
				expect(error).toBeInstanceOf(Error);
				expect(isPermanentTranscriptRefusal(error)).toBe(false);
			}
		} finally {
			chmodSync(layout, 0o600);
		}
	});

	it("refuses a missing file", async () => {
		expect(await refusal(readClientTranscriptFile(join(dir, "missing.jsonl"), { agentsDir: [agentsDir] }))).toBe(
			"missing",
		);
	});

	it("accepts an empty file", async () => {
		const path = file("empty.jsonl", "");
		const result = await readClientTranscriptFile(path, { agentsDir: [agentsDir] });
		expect(result.content).toBe("");
	});

	it("accepts a Claude Code line", async () => {
		const content = `${CLAUDE_LINE}\n`;
		const path = file("claude.jsonl", content);
		const result = await readClientTranscriptFile(path, { agentsDir: [agentsDir] });
		const stats = statSync(path);
		expect(result.realPath).toBe(path);
		expect(result.content).toBe(content);
		expect(result.sizeBytes).toBe(stats.size);
		expect(result.mtimeMs).toBe(stats.mtimeMs);
	});
});

describe("opened file location", () => {
	const swappedParentRefusal: ClientTranscriptRefusal = process.platform === "linux" ? "workspace_path" : "symlink";

	function privateAndOutside(): { readonly secrets: string; readonly parent: string; readonly path: string } {
		const secrets = join(agentsDir, ".secrets");
		mkdirSync(secrets, { recursive: true });
		writeFileSync(join(secrets, "x.jsonl"), '{"type":"private"}\n');
		const parent = join(dir, "outside");
		mkdirSync(parent);
		const path = join(parent, "x.jsonl");
		writeFileSync(path, `${CLAUDE_LINE}\n`);
		return { secrets, parent, path };
	}

	it("refuses a file whose parent becomes a link into the private dirs before open", async () => {
		const { secrets, parent, path } = privateAndOutside();
		const original = fsPromises.open;
		const swap = spyOn(fsPromises, "open").mockImplementation(async (target, flags, mode) => {
			renameSync(parent, join(dir, "outside-old"));
			symlinkSync(secrets, parent);
			return original(target, flags, mode);
		});
		try {
			expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe(swappedParentRefusal);
		} finally {
			swap.mockRestore();
		}
	});

	it("does not read a private file when the parent flips back right after open", async () => {
		const { secrets, parent, path } = privateAndOutside();
		const outsideOld = join(dir, "outside-old");
		const transitions: string[] = [];
		const originalOpen = fsPromises.open;
		const openSpy = spyOn(fsPromises, "open").mockImplementation(async (target, flags, mode) => {
			renameSync(parent, outsideOld);
			symlinkSync(secrets, parent);
			transitions.push("link");
			try {
				return await originalOpen(target, flags, mode);
			} finally {
				rmSync(parent);
				renameSync(outsideOld, parent);
				transitions.push("directory");
			}
		});
		try {
			expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe(swappedParentRefusal);
			expect(transitions).toEqual(["link", "directory"]);
			expect(lstatSync(parent).isDirectory()).toBe(true);
		} finally {
			openSpy.mockRestore();
		}
	});

	it("refuses a path whose parent becomes any symbolic link before open", async () => {
		const { parent, path } = privateAndOutside();
		const other = join(dir, "other");
		mkdirSync(other);
		writeFileSync(join(other, "x.jsonl"), `${CLAUDE_LINE}\n`);
		const original = fsPromises.open;
		const swap = spyOn(fsPromises, "open").mockImplementation(async (target, flags, mode) => {
			renameSync(parent, join(dir, "outside-old"));
			symlinkSync(other, parent);
			return original(target, flags, mode);
		});
		try {
			expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe(
				process.platform === "linux" ? "missing" : "symlink",
			);
		} finally {
			swap.mockRestore();
		}
	});

	it.skipIf(process.platform !== "linux")("refuses when the open handle path cannot be read", async () => {
		const path = file("plain.jsonl", `${CLAUDE_LINE}\n`);
		const failing = spyOn(fsPromises, "readlink").mockImplementation(async () => {
			throw Object.assign(new Error("EACCES"), { code: "EACCES" });
		});
		try {
			expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("workspace_path");
		} finally {
			failing.mockRestore();
		}
	});
});

describe("walkedPathRefusal", () => {
	interface FakeEntry {
		readonly link?: boolean;
		readonly dev?: number;
		readonly ino?: number;
	}

	function fakeLstat(entries: Record<string, FakeEntry>, visited: string[]) {
		return async (path: string) => {
			visited.push(path);
			const entry = entries[path] ?? {};
			return { isSymbolicLink: () => entry.link === true, dev: entry.dev ?? 1, ino: entry.ino ?? 1 };
		};
	}

	const opened = { dev: 7, ino: 9 };
	const target = "C:\\Users\\a\\x.jsonl";

	it("walks every component from the root down on win32", async () => {
		const visited: string[] = [];
		const lstatOf = fakeLstat({ [target]: { dev: 7, ino: 9 } }, visited);
		expect(await walkedPathRefusal(target, opened, "win32", lstatOf)).toBeUndefined();
		expect(visited).toEqual(["C:\\Users", "C:\\Users\\a", target, "C:\\Users", "C:\\Users\\a", target]);
	});

	it("refuses a symbolic link or junction in any component", async () => {
		for (const linked of ["C:\\Users", "C:\\Users\\a", target]) {
			const lstatOf = fakeLstat(
				{ [linked]: { link: true }, [target]: { dev: 7, ino: 9, link: linked === target } },
				[],
			);
			expect(await walkedPathRefusal(target, opened, "win32", lstatOf)).toBe("symlink");
		}
	});

	it("refuses a component that becomes a link after the file matches", async () => {
		const parent = "C:\\Users\\a";
		const seen = new Map<string, number>();
		const visited: string[] = [];
		const lstatOf = async (path: string) => {
			visited.push(path);
			const count = (seen.get(path) ?? 0) + 1;
			seen.set(path, count);
			return { isSymbolicLink: () => path === parent && count > 1, dev: 7, ino: 9 };
		};
		expect(await walkedPathRefusal(target, opened, "win32", lstatOf)).toBe("symlink");
		expect(visited).toEqual(["C:\\Users", parent, target, "C:\\Users", parent]);
	});

	it("retries when the path now names another file", async () => {
		const lstatOf = fakeLstat({ [target]: { dev: 7, ino: 10 } }, []);
		expect(await walkedPathRefusal(target, opened, "win32", lstatOf)).toBe("missing");
	});

	it("walks posix paths on other platforms", async () => {
		const visited: string[] = [];
		const lstatOf = fakeLstat({ "/a/b/x.jsonl": { dev: 7, ino: 9 } }, visited);
		expect(await walkedPathRefusal("/a/b/x.jsonl", opened, "freebsd", lstatOf)).toBeUndefined();
		expect(visited).toEqual(["/a", "/a/b", "/a/b/x.jsonl", "/a", "/a/b", "/a/b/x.jsonl"]);
	});
});

describe("transcriptFileErrorRefusal", () => {
	const fileError = (code: string) => Object.assign(new Error(code), { code });

	it("maps file errors that mean the path is not a readable regular file", () => {
		for (const code of [
			"ENOTDIR",
			"EISDIR",
			"ENAMETOOLONG",
			"ENXIO",
			"EOPNOTSUPP",
			"EACCES",
			"EPERM",
			"EINVAL",
			"ERR_INVALID_ARG_VALUE",
		]) {
			expect(transcriptFileErrorRefusal(fileError(code))).toBe("not_regular_file");
		}
		expect(transcriptFileErrorRefusal(fileError("ENOENT"))).toBe("missing");
		expect(transcriptFileErrorRefusal(fileError("ELOOP"))).toBe("symlink");
		expect(transcriptFileErrorRefusal(fileError("EIO"))).toBeUndefined();
	});
});

describe("hard-linked transcript owner", () => {
	it("reads a linked file in a directory owned by someone else", async () => {
		const target = file("owned.jsonl", `${CLAUDE_LINE}\n`);
		const parent = join(dir, "shared");
		mkdirSync(parent);
		const link = join(parent, "linked.jsonl");
		linkSync(target, link);
		const original = fsPromises.lstat;
		const spy = spyOn(fsPromises, "lstat").mockImplementation(async (path: PathLike) => {
			const stats = await original(path);
			if (path === parent) stats.uid += 1;
			return stats;
		});
		try {
			expect((await readClientTranscriptFile(link, { agentsDir: [agentsDir] })).content).toBe(`${CLAUDE_LINE}\n`);
			expect((await statClientTranscriptFile(link, { agentsDir: [agentsDir] })).links).toBe(2);
		} finally {
			spy.mockRestore();
		}
	});
});

describe("short reads of the first line", () => {
	it("accepts a valid transcript when each read returns a few bytes", async () => {
		const path = file("trickle.jsonl", `${CLAUDE_LINE}\n${CLAUDE_LINE}\n`);
		const probe = await open(path, "r");
		const proto: HandleRead = Object.getPrototypeOf(probe);
		await probe.close();
		const original = proto.read;
		const read = spyOn(proto, "read").mockImplementation(async function (
			this: FileHandle,
			buffer: Buffer,
			offset: number,
			length: number,
			position: number,
		) {
			return original.call(this, buffer, offset, Math.min(length, 7), position);
		});
		try {
			expect((await statClientTranscriptFile(path, { agentsDir: [agentsDir] })).realPath).toBe(path);
			expect((await readClientTranscriptFile(path, { agentsDir: [agentsDir] })).realPath).toBe(path);
		} finally {
			read.mockRestore();
		}
	});
});

describe("a file that changes while its first line is checked", () => {
	async function readProto(): Promise<HandleRead> {
		const probe = await open(file("probe.jsonl", "{}\n"), "r");
		const proto: HandleRead = Object.getPrototypeOf(probe);
		await probe.close();
		return proto;
	}

	it("does not return a stamp taken before the file grew", async () => {
		const path = file("growing.jsonl", `${CLAUDE_LINE}\n`);
		const proto = await readProto();
		const original = proto.read;
		let grown = false;
		const read = spyOn(proto, "read").mockImplementation(async function (
			this: FileHandle,
			buffer: Buffer,
			offset: number,
			length: number,
			position: number,
		) {
			if (!grown) {
				grown = true;
				appendFileSync(path, `${CLAUDE_LINE}\n`);
			}
			return original.call(this, buffer, offset, length, position);
		});
		try {
			const outcome = await statClientTranscriptFile(path, { agentsDir: [agentsDir] }).then(
				() => "accepted",
				(error: unknown) => (error instanceof ClientTranscriptRefusedError ? error.code : "changed"),
			);
			expect(grown).toBe(true);
			expect(outcome).toBe("changed");
		} finally {
			read.mockRestore();
		}
	});

	it("reports a short read of the first line as a change, not a malformed file", async () => {
		const line = JSON.stringify({ type: "user", text: "x".repeat(2 * 1024 * 1024) });
		const path = file("short.jsonl", `${line}\n`);
		const proto = await readProto();
		const original = proto.read;
		let reads = 0;
		const read = spyOn(proto, "read").mockImplementation(async function (
			this: FileHandle,
			buffer: Buffer,
			offset: number,
			length: number,
			position: number,
		) {
			if (++reads > 1) return { bytesRead: 0, buffer };
			return original.call(this, buffer, offset, length, position);
		});
		try {
			for (const check of [readClientTranscriptFile, statClientTranscriptFile]) {
				reads = 0;
				const outcome = await check(path, { agentsDir: [agentsDir] }).then(
					() => "accepted",
					(error: unknown) => (error instanceof ClientTranscriptRefusedError ? error.code : "changed"),
				);
				expect(outcome).toBe("changed");
			}
		} finally {
			read.mockRestore();
		}
	});
});

describe("paths that cannot be resolved", () => {
	it("refuses a path with a NUL byte", async () => {
		const path = `${file("nul.jsonl", `${CLAUDE_LINE}\n`)}\0.jsonl`;
		expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_regular_file");
		expect(await refusal(statClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_regular_file");
	});

	it("refuses a path longer than the filesystem allows", async () => {
		const path = join(dir, `${"a".repeat(300)}.jsonl`);
		expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_regular_file");
	});

	it("refuses a symlink loop", async () => {
		const loop = join(dir, "loop.jsonl");
		symlinkSync(loop, loop);
		expect(await refusal(readClientTranscriptFile(loop, { agentsDir: [agentsDir] }))).toBe("symlink");
	});

	it("refuses a file the daemon user cannot read", async () => {
		const path = file("denied.jsonl", `${CLAUDE_LINE}\n`);
		const original = fsPromises.open;
		const denied = spyOn(fsPromises, "open").mockImplementation(async (target, flags, mode) => {
			if (target === path) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
			return original(target, flags, mode);
		});
		try {
			expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_regular_file");
		} finally {
			denied.mockRestore();
		}
	});
});

describe("workspace roots that cannot be resolved", () => {
	it("refuses a transcript when a private root is a symlink loop", async () => {
		const path = file("loop-root.jsonl", `${CLAUDE_LINE}\n`);
		const loopedAgents = join(dir, ".agents-looped");
		mkdirSync(loopedAgents, { recursive: true });
		symlinkSync(join(loopedAgents, ".secrets"), join(loopedAgents, ".secrets"));
		const options = { agentsDir: [loopedAgents] };
		expect(await refusal(readClientTranscriptFile(path, options))).toBe("workspace_path");
		expect(await refusal(statClientTranscriptFile(path, options))).toBe("workspace_path");
	});

	it("keeps a missing transcript retryable when a private root cannot be resolved", async () => {
		const loopedAgents = join(dir, ".agents-looped");
		mkdirSync(loopedAgents, { recursive: true });
		symlinkSync(join(loopedAgents, ".secrets"), join(loopedAgents, ".secrets"));
		const missing = join(dir, "missing.jsonl");
		expect(await refusal(statClientTranscriptFile(missing, { agentsDir: [loopedAgents] }))).toBe("missing");
	});
});

describe("isNetworkTranscriptPath", () => {
	it("refuses UNC and device paths on win32", () => {
		for (const path of [
			"\\\\host\\share\\x.jsonl",
			"//host/share/x.jsonl",
			"\\\\?\\C:\\x.jsonl",
			"\\\\.\\pipe\\x.jsonl",
			"\\/host/share/x.jsonl",
		]) {
			expect(isNetworkTranscriptPath(path, "win32")).toBe(true);
		}
		expect(isNetworkTranscriptPath("C:\\Users\\a\\x.jsonl", "win32")).toBe(false);
	});

	it("refuses /net on darwin only", () => {
		expect(isNetworkTranscriptPath("/net/host/x.jsonl", "darwin")).toBe(true);
		expect(isNetworkTranscriptPath("/network.jsonl", "darwin")).toBe(false);
		expect(isNetworkTranscriptPath("/Users/a/net/x.jsonl", "darwin")).toBe(false);
		expect(isNetworkTranscriptPath("/net/host/x.jsonl", "linux")).toBe(false);
	});

	it("refuses /net spellings that resolve to /net on darwin", () => {
		for (const path of ["//net/host/x.jsonl", "/tmp/../net/host/x.jsonl", "/NET/host/x.jsonl", "/net"]) {
			expect(isNetworkTranscriptPath(path, "darwin")).toBe(true);
		}
	});

	const networkPath =
		process.platform === "win32"
			? "\\\\host\\share\\x.jsonl"
			: process.platform === "darwin"
				? "/net/host/x.jsonl"
				: "";
	it.skipIf(networkPath === "")("refuses a network path before touching the file system", async () => {
		expect(await refusal(readClientTranscriptFile(networkPath, { agentsDir: [agentsDir] }))).toBe("network_path");
	});

	it.skipIf(networkPath === "")("refuses a .jsonl link that resolves to a network path before open", async () => {
		const link = join(dir, "remote.jsonl");
		symlinkSync(networkPath, link);
		const original = fsPromises.realpath;
		const realpath = spyOn(fsPromises, "realpath").mockImplementation(async (path: PathLike) =>
			path === link ? networkPath : original(path),
		);
		const opened = spyOn(fsPromises, "open").mockRejectedValue(new Error("opened"));
		try {
			expect(await refusal(readClientTranscriptFile(link, { agentsDir: [agentsDir] }))).toBe("network_path");
			expect(await refusal(statClientTranscriptFile(link, { agentsDir: [agentsDir] }))).toBe("network_path");
			expect(opened).not.toHaveBeenCalled();
		} finally {
			realpath.mockRestore();
			opened.mockRestore();
		}
	});
});

describe("transcript first line", () => {
	const variants = [
		{ name: "read", check: (path: string) => readClientTranscriptFile(path, { agentsDir: [agentsDir] }) },
		{ name: "stat", check: (path: string) => statClientTranscriptFile(path, { agentsDir: [agentsDir] }) },
	];
	const midLength = 200 * 1024;

	for (const { name, check } of variants) {
		it(`${name} variant accepts a first line between 64 KiB and 1 MiB`, async () => {
			const line = JSON.stringify({ type: "user", text: "x".repeat(midLength) });
			const path = file("mid.jsonl", `${line}\n${CLAUDE_LINE}\n`);
			expect((await check(path)).realPath).toBe(path);
		});

		it(`${name} variant refuses a first line between 64 KiB and 1 MiB that is not a JSON object`, async () => {
			const path = file("mid-bad.jsonl", `{"text":"${"x".repeat(midLength)}\n${CLAUDE_LINE}\n`);
			expect(await refusal(check(path))).toBe("not_transcript");
		});

		it(`${name} variant skips leading blank lines`, async () => {
			const good = file("blank-good.jsonl", `\n  \n\n${CLAUDE_LINE}\n`);
			const bad = file("blank-bad.jsonl", "\n  \n\nnot json\n");
			expect((await check(good)).realPath).toBe(good);
			expect(await refusal(check(bad))).toBe("not_transcript");
		});

		it(`${name} variant refuses a first line led by a vertical tab or form feed`, async () => {
			const vt = file("vt.jsonl", `\v{}\n${CLAUDE_LINE}\n`);
			const ff = file("ff.jsonl", `\f{}\n${CLAUDE_LINE}\n`);
			expect(await refusal(check(vt))).toBe("not_transcript");
			expect(await refusal(check(ff))).toBe("not_transcript");
		});

		it(`${name} variant accepts a small blank-only file and an empty file`, async () => {
			const blank = file("blank-small.jsonl", " \n\t\r\n  \n");
			const empty = file("empty.jsonl", "");
			expect((await check(blank)).realPath).toBe(blank);
			expect((await check(empty)).realPath).toBe(empty);
		});

		it(`${name} variant accepts a blank-only file over 1 MiB`, async () => {
			const path = file("blank-big.jsonl", "\n".repeat(1024 * 1024 + 1));
			expect((await check(path)).realPath).toBe(path);
		});

		it(`${name} variant skips a run of blank lines longer than 1 MiB`, async () => {
			const blankHead = file("blank-head.jsonl", `${"\n".repeat(1024 * 1024)}${CLAUDE_LINE}\n`);
			const blankBad = file("blank-bad-head.jsonl", `${"\n".repeat(1024 * 1024)}not json\n`);
			expect((await check(blankHead)).realPath).toBe(blankHead);
			expect(await refusal(check(blankBad))).toBe("not_transcript");
		});

		it(`${name} variant refuses a first line over 1 MiB that starts with { and is not JSON`, async () => {
			const path = file("long-bad-first.jsonl", `{"text":"${"x".repeat(2 * 1024 * 1024)}\n${CLAUDE_LINE}\n`);
			expect(await refusal(check(path))).toBe("not_transcript");
		});

		it(`${name} variant accepts a first line over 1 MiB that is a JSON object`, async () => {
			const line = JSON.stringify({ type: "user", text: "x".repeat(3 * 1024 * 1024) });
			const path = file("long-good-first.jsonl", `${line}\n${CLAUDE_LINE}\n`);
			expect((await check(path)).realPath).toBe(path);
		});

		it(`${name} variant refuses an unterminated first line over 1 MiB that is not JSON`, async () => {
			const path = file("long-bad-unterminated.jsonl", `{"text":"${"x".repeat(2 * 1024 * 1024)}`);
			expect(await refusal(check(path))).toBe("not_transcript");
		});

		it(`${name} variant accepts an unterminated last line`, async () => {
			const single = file("single.jsonl", CLAUDE_LINE);
			const partial = file("partial.jsonl", `${CLAUDE_LINE}\n{"type":"us`);
			expect((await check(single)).realPath).toBe(single);
			expect((await check(partial)).realPath).toBe(partial);
		});

		it(`${name} variant refuses an unterminated first line that is not a JSON object`, async () => {
			const path = file("partial-first.jsonl", '{"type":"us');
			expect(await refusal(check(path))).toBe("not_transcript");
		});
	}

	it("read variant refuses a first line over 1 MiB that is not a JSON object", async () => {
		const path = file("long-bad.jsonl", `{"text":"${"x".repeat(2 * 1024 * 1024)}\n${CLAUDE_LINE}\n`);
		expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_transcript");
	});

	it("read variant checks the first line before reading the whole file", async () => {
		const path = file("key.jsonl", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n");
		const probe = await open(path, "r");
		const proto: HandleReadFile = Object.getPrototypeOf(probe);
		await probe.close();
		const readFile = spyOn(proto, "readFile");
		try {
			expect(await refusal(readClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_transcript");
			expect(readFile).not.toHaveBeenCalled();
		} finally {
			readFile.mockRestore();
		}
	});
});

describe("event loop during a very large first line", () => {
	it("keeps timers running while a 40 MiB first line is validated", async () => {
		const items = '1,{"k":null},'.repeat(Math.floor((40 * 1024 * 1024) / 13));
		const path = file("huge.jsonl", `{"a":[${items}0]}\n${CLAUDE_LINE}\n`);
		let last = performance.now();
		let widest = 0;
		const timer = setInterval(() => {
			const now = performance.now();
			widest = Math.max(widest, now - last);
			last = now;
		}, 1);
		try {
			for (const check of [statClientTranscriptFile, readClientTranscriptFile]) {
				const result = await check(path, { agentsDir: [agentsDir] });
				expect(result.realPath).toBe(path);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(widest).toBeLessThan(100);
		} finally {
			clearInterval(timer);
		}
	});
});

describe("statClientTranscriptFile", () => {
	it("stat variant accepts a first line over 1 MiB that starts with {", async () => {
		const line = JSON.stringify({ type: "user", text: "x".repeat(2 * 1024 * 1024) });
		const path = file("long.jsonl", `${line}\n${CLAUDE_LINE}\n`);
		const result = await statClientTranscriptFile(path, { agentsDir: [agentsDir] });
		expect(result.realPath).toBe(path);
		expect(result.sizeBytes).toBe(statSync(path).size);
	});

	it("stat variant reads no content", async () => {
		const path = file("claude.jsonl", `${CLAUDE_LINE}\n`);
		const result = await statClientTranscriptFile(path, { agentsDir: [agentsDir] });
		expect("content" in result).toBe(false);
		expect(result.mtimeMs).toBe(statSync(path).mtimeMs);
	});

	it("stat variant refuses a first line that is not a JSON object", async () => {
		const path = file("key.jsonl", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n");
		expect(await refusal(statClientTranscriptFile(path, { agentsDir: [agentsDir] }))).toBe("not_transcript");
	});
});
