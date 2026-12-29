import {
	createWriteStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import {
	getSkillsRunnerCommand,
	resolveWorkspacePath,
	resolvePrimaryPackageManager,
	spawnHidden as spawn,
} from "@signet/core";
import type { Hono } from "hono";
import type { Entry, ZipFile } from "yauzl";
import * as yauzl from "yauzl";
import type { AuthMode } from "../../auth/index.js";
import { type DbAccessor, getDbAccessor } from "../../db/owner/accessor.js";
import { logger } from "../../runtime/logging/logger.js";
import { type EmbeddingConfig, loadMemoryConfig, readRuntimeConfig } from "../../config/memory-config.js";
import { uninstallSkillNode } from "../../workers/skills/graph.js";
import { isSkillName } from "../../workers/skills/names.js";
import {
	type ReconcilerDeps,
	reconcileSkillFile,
	withSkillReconciliationLock,
} from "../../workers/skills/reconciler.js";
import { jsonBody } from "../server/request-body";

function getAgentsDir(): string {
	return resolveWorkspacePath().path;
}

function getSkillsDir(): string {
	return join(getAgentsDir(), "skills");
}

interface SkillMeta {
	description: string;
	version?: string;
	author?: string;
	maintainer?: string;
	license?: string;
	user_invocable?: boolean;
	arg_hint?: string;
	verified?: boolean;
	permissions?: string[];
}

type CatalogEntry = {
	source: string;
	skillId: string;
	name: string;
	installs: number;
};

type ClawhubItem = {
	slug: string;
	displayName: string;
	summary: string;
	tags: { latest: string };
	stats: {
		downloads: number;
		installsAllTime: number;
		installsCurrent: number;
		stars: number;
		comments: number;
		versions: number;
	};
	createdAt: number;
	updatedAt: number;
	latestVersion: {
		version: string;
		createdAt: number;
		changelog: string;
	};
};

type SkillBrowseResult = {
	name: string;
	fullName: string;
	catalogKey: string;
	installs: string;
	installsRaw: number;
	popularityScore: number;
	description: string;
	installed: boolean;
	provider: "skills.sh" | "clawhub" | "signet";
	category: string;
	stars?: number;
	downloads?: number;
	versions?: number;
	author?: string;
	maintainer?: string;
	verified?: boolean;
	permissions?: string[];
	official?: boolean;
	builtin?: boolean;
};

let catalogCache: CatalogEntry[] = [];
let catalogFetchedAt = 0;
let clawhubCache: ClawhubItem[] = [];
let clawhubFetchedAt = 0;
const CATALOG_TTL = 10 * 60 * 1000;
const CATALOG_FETCH_TIMEOUT_MS = 1500;
const CLAWHUB_CATALOG_TIMEOUT_MS = 8000;
const CLAWHUB_DOWNLOAD_BASE = process.env.CLAWHUB_DOWNLOAD_BASE ?? "https://clawhub.ai/api/v1/download";
const MAX_CLAWHUB_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_CLAWHUB_ZIP_ENTRIES = 500;
const MAX_CLAWHUB_ENTRY_BYTES = 25 * 1024 * 1024;
const MAX_CLAWHUB_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;

export async function fetchCatalogUrl(
	url: string,
	timeoutMs: number,
	extraHeaders: Record<string, string> = {},
): Promise<Response> {
	return fetch(url, {
		headers: { "User-Agent": "signet-daemon", ...extraHeaders },
		signal: AbortSignal.timeout(timeoutMs),
	});
}

const MAX_CATALOG_RESPONSE_BYTES = 5 * 1024 * 1024;
export async function readCatalogResponseText(res: Response, limit = MAX_CATALOG_RESPONSE_BYTES): Promise<string> {
	const contentLength = res.headers.get("content-length");
	if (contentLength) {
		const bytes = Number(contentLength);
		if (Number.isFinite(bytes) && bytes > limit) {
			throw new Error(`catalog response too large: ${bytes} bytes`);
		}
	}
	if (!res.body) throw new Error("catalog response did not include a response body");

	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) return text + decoder.decode();
			bytes += chunk.value.byteLength;
			if (bytes > limit) {
				await reader.cancel().catch(() => undefined);
				throw new Error(`catalog response too large: more than ${limit} bytes`);
			}
			text += decoder.decode(chunk.value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

export async function readCatalogResponseJson<T>(res: Response, limit = MAX_CATALOG_RESPONSE_BYTES): Promise<T> {
	return JSON.parse(await readCatalogResponseText(res, limit)) as T;
}

function readBlockScalar(after: string, literal: boolean): string {
	const lines: string[] = [];
	for (const line of after.split("\n").slice(1)) {
		if (line.trim() !== "" && !/^\s/.test(line)) break;
		lines.push(line);
	}
	while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
	const indent = lines.find((line) => line.trim() !== "")?.match(/^\s*/)?.[0].length ?? 0;
	const body = lines.map((line) => line.slice(indent).trimEnd());
	if (literal) return body.join("\n");
	return body.reduce((out, line) => {
		if (line === "") return `${out}\n`;
		return out === "" || out.endsWith("\n") ? out + line : `${out} ${line}`;
	}, "");
}

export function parseSkillFrontmatter(content: string): SkillMeta {
	const match = content.match(/^---\n([\s\S]*?)\n---/);
	if (!match) return { description: "" };

	const fm = match[1];
	const get = (key: string) => {
		const m = fm.match(new RegExp(`^${key}:[ \\t]*(.*)$`, "m"));
		if (!m) return "";
		const value = m[1].trim();
		const block = /^([|>])[+-]?$/.exec(value);
		return block
			? readBlockScalar(fm.slice((m.index ?? 0) + m[0].length), block[1] === "|")
			: value.replace(/^["']|["']$/g, "");
	};
	const getList = (key: string): string[] | undefined => {
		const raw = get(key);
		if (!raw) return undefined;
		const trimmed = raw.trim();
		if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
			const values = trimmed
				.slice(1, -1)
				.split(",")
				.map((v) => v.trim().replace(/^["']|["']$/g, ""))
				.filter(Boolean);
			return values.length > 0 ? values : undefined;
		}
		const values = trimmed
			.split(",")
			.map((v) => v.trim().replace(/^["']|["']$/g, ""))
			.filter(Boolean);
		return values.length > 0 ? values : undefined;
	};

	return {
		description: get("description"),
		version: get("version") || undefined,
		author: get("author") || undefined,
		maintainer: get("maintainer") || get("author") || undefined,
		license: get("license") || undefined,
		user_invocable: /^user_invocable:\s*true$/m.test(fm),
		arg_hint: get("arg_hint") || undefined,
		verified: /^verified:\s*true$/m.test(fm) ? true : /^verified:\s*false$/m.test(fm) ? false : undefined,
		permissions: getList("permissions"),
	};
}

export function listInstalledSkills() {
	if (!existsSync(getSkillsDir())) return [];

	return readdirSync(getSkillsDir(), { withFileTypes: true })
		.filter((d) => d.isDirectory() && isSkillName(d.name))
		.flatMap((d) => {
			const skillMdPath = join(getSkillsDir(), d.name, "SKILL.md");
			if (!existsSync(skillMdPath)) return [];
			try {
				const content = readFileSync(skillMdPath, "utf-8");
				const meta = parseSkillFrontmatter(content);
				return [{ name: d.name, ...meta, path: join(getSkillsDir(), d.name) }];
			} catch {
				return [];
			}
		});
}

export function formatInstalls(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
	return String(n);
}

function inferSkillCategory(input: string): string {
	const value = input.toLowerCase();
	if (/ui|design|css|react|svelte|frontend/.test(value)) return "UI";
	if (/security|auth|token|secret|vault/.test(value)) return "Security";
	if (/database|sql|sqlite|postgres|mongo|vector/.test(value)) {
		return "Data";
	}
	if (/memory|rag|search|docs|knowledge/.test(value)) return "Knowledge";
	if (/web|browser|crawl|scrap|http/.test(value)) return "Web";
	if (/git|ci|build|deploy|test|debug|lint/.test(value)) {
		return "Development";
	}
	if (/agent|automation|workflow|task/.test(value)) return "Automation";
	return "Other";
}

function calculateSkillPopularity(input: { installsRaw: number; stars?: number; verified?: boolean }): number {
	const stars = input.stars ?? 0;
	const verifiedBoost = input.verified ? 5_000 : 0;
	return input.installsRaw + stars * 200 + verifiedBoost;
}

function createSkillBrowseResult(input: Omit<SkillBrowseResult, "catalogKey">): SkillBrowseResult {
	return {
		...input,
		catalogKey: `${input.provider}:${input.fullName}:${input.name}`,
	};
}

function dedupeSkillBrowseResults(results: SkillBrowseResult[]): SkillBrowseResult[] {
	const byKey = new Map<string, SkillBrowseResult>();
	for (const result of results) {
		const existing = byKey.get(result.catalogKey);
		if (!existing || result.popularityScore > existing.popularityScore) {
			byKey.set(result.catalogKey, result);
		}
	}
	return Array.from(byKey.values());
}

async function fetchCatalog(): Promise<CatalogEntry[]> {
	const now = Date.now();
	if (catalogCache.length > 0 && now - catalogFetchedAt < CATALOG_TTL) {
		return catalogCache;
	}
	logger.info("skills", "Fetching skills.sh catalog");
	try {
		const res = await fetchCatalogUrl("https://skills.sh", CATALOG_FETCH_TIMEOUT_MS);
		const html = await readCatalogResponseText(res);
		const entries: CatalogEntry[] = [];
		const re =
			/\{\\"source\\":\\"([^\\]+)\\",\\"skillId\\":\\"([^\\]+)\\",\\"name\\":\\"([^\\]+)\\",\\"installs\\":(\d+)\}/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(html)) !== null) {
			entries.push({
				source: m[1],
				skillId: m[2],
				name: m[3],
				installs: Number(m[4]),
			});
		}
		if (entries.length > 0) {
			catalogCache = entries;
			catalogFetchedAt = now;
			logger.info("skills", `Cached ${entries.length} skills`);
		}
		return entries.length > 0 ? entries : catalogCache;
	} catch (err) {
		logger.error("skills", "Catalog fetch failed", err as Error);
		return catalogCache;
	}
}

interface ClawhubCatalog {
	readonly items: ClawhubItem[];
	readonly answered: boolean;
}

async function fetchClawhubCatalog(): Promise<ClawhubCatalog> {
	const now = Date.now();
	if (clawhubFetchedAt > 0 && now - clawhubFetchedAt < CATALOG_TTL) {
		return { items: clawhubCache, answered: true };
	}
	logger.info("skills", "Fetching ClawHub catalog");
	const items: ClawhubItem[] = [];
	const deadline = now + CLAWHUB_CATALOG_TIMEOUT_MS;
	try {
		let cursor: string | undefined;
		const MAX_ITEMS = 500;
		const MAX_PAGES = 10;
		let page = 0;
		while (page < MAX_PAGES && items.length < MAX_ITEMS) {
			if (Date.now() >= deadline) throw new Error("ClawHub catalog fetch ran out of time");
			const url = new URL("https://clawhub.ai/api/v1/skills");
			url.searchParams.set("sort", "downloads");
			url.searchParams.set("limit", "50");
			if (cursor) url.searchParams.set("cursor", cursor);

			const res = await fetchCatalogUrl(url.toString(), Math.max(1, deadline - Date.now()));
			if (!res.ok) throw new Error(`ClawHub returned ${res.status}`);
			const data = await readCatalogResponseJson<{
				items: ClawhubItem[];
				nextCursor: string | null;
			}>(res);
			items.push(...data.items);
			if (!data.nextCursor) break;
			cursor = data.nextCursor;
			page++;
		}
		clawhubCache = items;
		clawhubFetchedAt = now;
		logger.info("skills", `Cached ${items.length} ClawHub skills`);
		return { items, answered: true };
	} catch (err) {
		logger.error("skills", "ClawHub catalog fetch failed", err as Error);
		return { items: items.length >= clawhubCache.length ? items : clawhubCache, answered: false };
	}
}

function getSignetSkillsSourceDir(): string | null {
	if (process.env.SIGNET_SKILLS_SOURCE && existsSync(process.env.SIGNET_SKILLS_SOURCE)) {
		return process.env.SIGNET_SKILLS_SOURCE;
	}
	const devPath = join(__dirname, "..", "..", "..", "..", "..", "skills");
	if (existsSync(devPath)) return devPath;
	const distPath = join(__dirname, "..", "..", "skills");
	if (existsSync(distPath)) return distPath;
	const distPath2 = join(__dirname, "..", "skills");
	if (existsSync(distPath2)) return distPath2;
	return null;
}

function listSignetOfficialSkills(): SkillBrowseResult[] {
	const sourceDir = getSignetSkillsSourceDir();
	if (!sourceDir || !existsSync(sourceDir)) return [];

	const installed = listInstalledSkills().map((s) => s.name);

	return readdirSync(sourceDir, { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.flatMap((d) => {
			const skillMdPath = join(sourceDir, d.name, "SKILL.md");
			if (!existsSync(skillMdPath)) return [];
			try {
				const content = readFileSync(skillMdPath, "utf-8");
				const meta = parseSkillFrontmatter(content);
				const isBuiltin = /^builtin:\s*true$/m.test(content);
				return [
					createSkillBrowseResult({
						name: d.name,
						fullName: "Signet-AI/signetai",
						installs: isBuiltin ? "built-in" : "--",
						installsRaw: isBuiltin ? 100_000 : 10_000,
						popularityScore: isBuiltin ? 200_000 : 50_000,
						description: meta.description,
						installed: installed.includes(d.name),
						provider: "signet" as const,
						category: inferSkillCategory(`${d.name} ${meta.description}`),
						author: "Signet AI",
						maintainer: "Signet-AI/signetai",
						verified: true,
						permissions: meta.permissions,
						official: true,
						builtin: isBuiltin,
					}),
				];
			} catch {
				return [];
			}
		});
}
let fetchEmbeddingFn: ((text: string, cfg: EmbeddingConfig) => Promise<number[] | null>) | null = null;

export function setFetchEmbedding(fn: (text: string, cfg: EmbeddingConfig) => Promise<number[] | null>): void {
	fetchEmbeddingFn = fn;
}

function getAccessorSafe(): DbAccessor | null {
	try {
		return getDbAccessor();
	} catch {
		return null;
	}
}

type SkillInstallPlan =
	| {
			kind: "skills-cli";
			pkg: string;
			args: string[];
	  }
	| {
			kind: "clawhub";
			slug: string;
	  };

export function buildSkillInstallPlan(name: string, source?: string): SkillInstallPlan {
	if (source?.startsWith("clawhub@")) {
		const slug = source.slice("clawhub@".length);
		return { kind: "clawhub", slug: slug || name };
	}

	const pkg = source || name;
	const args = ["add", pkg, "--project", "--agent", "universal", "--copy", "--yes"];
	if (source && source !== name && /^[\w-]+\/[\w.-]+$/.test(source)) {
		args.push("--skill", name);
	}
	return { kind: "skills-cli", pkg, args };
}

type ClawhubZipEntryKind = "file" | "directory";

type ClawhubZipEntryMetadata = {
	fileName: string;
	externalFileAttributes: number;
	uncompressedSize?: number;
	versionMadeBy: number;
	encrypted?: boolean;
};

const ZIP_UNIX_HOST = 3;
const ZIP_MODE_TYPE_MASK = 0o170000;
const ZIP_MODE_DIRECTORY = 0o040000;
const ZIP_MODE_REGULAR_FILE = 0o100000;

function normalizeZipEntryPath(entry: string): string | null {
	const normalized = entry.replaceAll("\\", "/");
	if (!normalized || normalized.includes("\0") || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
		return null;
	}
	const path = normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
	if (!path) return null;
	return path.split("/").every((part) => part && part !== "." && part !== "..") ? path : null;
}

export function validateClawhubZipEntryMetadata(
	entry: ClawhubZipEntryMetadata,
): { ok: true; path: string; kind: ClawhubZipEntryKind } | { ok: false; error: string } {
	const path = normalizeZipEntryPath(entry.fileName);
	if (!path) return { ok: false, error: "ClawHub zip contains unsafe paths" };
	if (entry.encrypted) return { ok: false, error: "ClawHub zip contains encrypted entries" };
	if (entry.uncompressedSize !== undefined && entry.uncompressedSize > MAX_CLAWHUB_ENTRY_BYTES) {
		return { ok: false, error: "ClawHub zip entry is too large" };
	}

	const unixMode = entry.versionMadeBy >> 8 === ZIP_UNIX_HOST ? entry.externalFileAttributes >>> 16 : 0;
	const impliedDirectory = entry.fileName.replaceAll("\\", "/").endsWith("/");
	if (unixMode === 0) return { ok: true, path, kind: impliedDirectory ? "directory" : "file" };

	const kind = unixMode & ZIP_MODE_TYPE_MASK;
	if (kind === ZIP_MODE_DIRECTORY) return { ok: true, path, kind: "directory" };
	if (kind === ZIP_MODE_REGULAR_FILE && !impliedDirectory) return { ok: true, path, kind: "file" };
	return { ok: false, error: "ClawHub zip contains unsupported entry types" };
}

export async function validateExtractedSkillTree(root: string): Promise<{ ok: true } | { ok: false; error: string }> {
	const skillMd = await lstat(join(root, "SKILL.md")).catch(() => undefined);
	if (!skillMd) {
		return { ok: false, error: "Skill package did not contain a root SKILL.md" };
	}
	if (!skillMd.isFile()) {
		return { ok: false, error: "Skill package root SKILL.md must be a regular file" };
	}

	const stack = [root];
	while (stack.length > 0) {
		const dir = stack.pop();
		if (!dir) continue;
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			const path = join(dir, entry.name);
			if (entry.isSymbolicLink()) {
				return { ok: false, error: "Skill package contains symbolic links" };
			}
			if (entry.isDirectory()) {
				stack.push(path);
				continue;
			}
			if (!entry.isFile()) {
				return { ok: false, error: "Skill package contains non-regular files" };
			}
		}
	}

	return { ok: true };
}

function openZip(path: string): Promise<ZipFile> {
	return new Promise((resolveZip, reject) => {
		yauzl.open(
			path,
			{
				autoClose: true,
				lazyEntries: true,
				strictFileNames: true,
				validateEntrySizes: true,
			},
			(err, zip) => {
				if (err) {
					reject(err);
					return;
				}
				if (!zip) {
					reject(new Error("Unable to open ClawHub zip"));
					return;
				}
				resolveZip(zip);
			},
		);
	});
}

function openZipEntryStream(zip: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
	return new Promise((resolveStream, reject) => {
		zip.openReadStream(entry, (err, stream) => {
			if (err) {
				reject(err);
				return;
			}
			resolveStream(stream);
		});
	});
}

function resolveExtractPath(root: string, entryPath: string): string | null {
	const target = resolve(root, entryPath);
	const rel = relative(resolve(root), target);
	return !rel || rel.startsWith("..") || isAbsolute(rel) ? null : target;
}

async function extractClawhubZip(
	zipPath: string,
	extractDir: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
	const zip = await openZip(zipPath);
	return new Promise((resolveExtract) => {
		let done = false;
		let entries = 0;
		let totalUncompressedBytes = 0;
		const fail = (error: string): void => {
			if (done) return;
			done = true;
			zip.close();
			resolveExtract({ ok: false, error });
		};
		const pass = (): void => {
			if (done) return;
			done = true;
			resolveExtract({ ok: true });
		};

		zip.on("error", (err) => fail(err.message));
		zip.on("end", pass);
		zip.on("entry", (entry: Entry) => {
			entries += 1;
			totalUncompressedBytes += entry.uncompressedSize;
			if (entries > MAX_CLAWHUB_ZIP_ENTRIES) {
				fail("ClawHub zip contains too many entries");
				return;
			}
			if (totalUncompressedBytes > MAX_CLAWHUB_UNCOMPRESSED_BYTES) {
				fail("ClawHub zip uncompressed content is too large");
				return;
			}

			const validation = validateClawhubZipEntryMetadata({
				fileName: entry.fileName,
				externalFileAttributes: entry.externalFileAttributes,
				uncompressedSize: entry.uncompressedSize,
				versionMadeBy: entry.versionMadeBy,
				encrypted: entry.isEncrypted(),
			});
			if (!validation.ok) {
				fail(validation.error);
				return;
			}

			const target = resolveExtractPath(extractDir, validation.path);
			if (!target) {
				fail("ClawHub zip contains unsafe paths");
				return;
			}

			if (validation.kind === "directory") {
				mkdirSync(target, { recursive: true });
				zip.readEntry();
				return;
			}

			mkdirSync(dirname(target), { recursive: true });
			openZipEntryStream(zip, entry)
				.then((stream) => pipeline(stream, createWriteStream(target)))
				.then(() => zip.readEntry())
				.catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
		});
		zip.readEntry();
	});
}

async function writeResponseBodyToFileWithLimit(
	res: Response,
	path: string,
	limit: number,
): Promise<{ ok: true; bytes: number } | { ok: false; error: string }> {
	const header = res.headers.get("content-length");
	if (header) {
		const bytes = Number(header);
		if (Number.isFinite(bytes) && bytes > limit) {
			return { ok: false, error: "ClawHub download is too large" };
		}
	}
	if (!res.body) return { ok: false, error: "ClawHub download did not include a response body" };

	const reader = res.body.getReader();
	const output = createWriteStream(path);
	let bytes = 0;
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			bytes += chunk.value.byteLength;
			if (bytes > limit) {
				output.destroy();
				return { ok: false, error: "ClawHub download is too large" };
			}
			await new Promise<void>((resolveWrite, rejectWrite) => {
				output.write(chunk.value, (err) => {
					if (err) rejectWrite(err);
					else resolveWrite();
				});
			});
		}
		await new Promise<void>((resolveEnd) => output.end(resolveEnd));
		return { ok: true, bytes };
	} finally {
		reader.releaseLock();
	}
}

type SkillInstallResult = { success: true; output: string; paths: string[] } | { success: false; error: string };

async function placeSkills(sources: readonly { name: string; dir: string }[]): Promise<string[]> {
	const seen = new Set<string>();
	for (const source of sources) {
		if (!isSkillName(source.name)) {
			throw new Error(`Nothing was installed: Signet cannot manage a skill named ${source.name}`);
		}
		const folded = source.name.normalize("NFC").toLowerCase();
		if (seen.has(folded)) {
			throw new Error(`Nothing was installed: two skills are named ${folded} apart from letter case`);
		}
		seen.add(folded);
		if (!(await lstat(source.dir)).isDirectory()) {
			throw new Error(`Nothing was installed: ${source.name} is not a folder`);
		}
		const validation = await validateExtractedSkillTree(source.dir);
		if (!validation.ok) throw new Error(validation.error);
	}
	const skillsDir = getSkillsDir();
	await mkdir(skillsDir, { recursive: true });
	const staging = await mkdtemp(join(skillsDir, ".install-"));
	try {
		for (const source of sources) await cp(source.dir, join(staging, source.name), { recursive: true });
		const taken = sources.find((source) => existsSync(join(skillsDir, source.name)))?.name;
		if (taken !== undefined) {
			throw new Error(`A skill named ${taken} is already installed. Remove it first: signet skill uninstall ${taken}`);
		}
		const placed: string[] = [];
		try {
			for (const { name } of sources) {
				renameSync(join(staging, name), join(skillsDir, name));
				placed.push(name);
			}
		} catch (err) {
			for (const name of placed) {
				await rename(join(skillsDir, name), join(staging, name)).catch((error: unknown) => {
					logger.warn("skills", "A skill of a failed install could not be taken back", { name, error: String(error) });
				});
			}
			throw err;
		}
		return placed.map((name) => join(skillsDir, name));
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

function runSkillsInstaller(
	command: string,
	args: readonly string[],
	cwd: string,
): Promise<{ ok: true; output: string } | { ok: false; error: string }> {
	return new Promise((done) => {
		const proc = spawn(command, args, { cwd, env: { ...process.env }, timeout: 60000 });
		let stdout = "";
		let stderr = "";
		proc.stdout.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		proc.stderr.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		proc.on("close", (code) => {
			if (code === 0) done({ ok: true, output: stdout });
			else done({ ok: false, error: stderr || stdout || `Install exited with code ${code}` });
		});
		proc.on("error", (err: Error) => done({ ok: false, error: err.message }));
	});
}

async function installRepositorySkills(args: string[]): Promise<SkillInstallResult> {
	const packageManager = resolvePrimaryPackageManager({
		agentsDir: getAgentsDir(),
		agentConfig: readRuntimeConfig(getAgentsDir()).yaml,
		env: process.env,
	});
	const command = getSkillsRunnerCommand(packageManager.family, args);

	logger.info("skills", "Using package manager", {
		command: `${command.command} ${command.args.join(" ")}`,
		family: packageManager.family,
		source: packageManager.source,
		reason: packageManager.reason,
	});

	const staging = await mkdtemp(join(tmpdir(), "signet-skills-"));
	try {
		const installed = join(staging, ".agents", "skills");
		await mkdir(installed, { recursive: true });
		const run = await runSkillsInstaller(command.command, command.args, staging);
		if (!run.ok) return { success: false, error: run.error };
		const names = (await readdir(installed)).sort();
		if (names.length === 0) {
			return { success: false, error: `The skills installer produced no skill. ${run.output}`.trim() };
		}
		const paths = await placeSkills(names.map((name) => ({ name, dir: join(installed, name) })));
		return { success: true, output: `Installed ${names.join(", ")} to ${getSkillsDir()}`, paths };
	} catch (err) {
		return { success: false, error: err instanceof Error ? err.message : String(err) };
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

async function installClawhubSkill(slug: string): Promise<SkillInstallResult> {
	if (!/^(?!\.{1,2}$)[\w.-]+$/.test(slug)) {
		return { success: false, error: "Invalid ClawHub skill slug" };
	}

	const tempRoot = mkdtempSync(join(tmpdir(), "signet-clawhub-skill-"));
	const zipPath = join(tempRoot, `${slug}.zip`);
	const extractDir = join(tempRoot, "extract");

	try {
		const url = new URL(CLAWHUB_DOWNLOAD_BASE);
		url.searchParams.set("slug", slug);
		const res = await fetchCatalogUrl(url.toString(), CATALOG_FETCH_TIMEOUT_MS);
		if (!res.ok) {
			return { success: false, error: `ClawHub download failed with HTTP ${res.status}` };
		}

		const download = await writeResponseBodyToFileWithLimit(res, zipPath, MAX_CLAWHUB_ZIP_BYTES);
		if (!download.ok) {
			return { success: false, error: download.error };
		}

		mkdirSync(extractDir, { recursive: true });
		const extracted = await extractClawhubZip(zipPath, extractDir);
		if (!extracted.ok) {
			return { success: false, error: extracted.error };
		}

		const paths = await placeSkills([{ name: slug, dir: extractDir }]);
		return { success: true, output: `Installed ClawHub skill ${slug}`, paths };
	} catch (err) {
		return { success: false, error: err instanceof Error ? err.message : String(err) };
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}
async function onSkillInstalled(skillName: string): Promise<void> {
	const accessor = getAccessorSafe();
	if (!accessor || !fetchEmbeddingFn) return;

	const memoryCfg = loadMemoryConfig(getAgentsDir());
	if (!memoryCfg.pipelineV2.procedural.enabled) return;

	const deps: ReconcilerDeps = {
		accessor,
		pipelineConfig: memoryCfg.pipelineV2,
		embeddingConfig: memoryCfg.embedding,
		fetchEmbedding: fetchEmbeddingFn,
		agentsDir: getAgentsDir(),
	};
	const result = await reconcileSkillFile(skillName, join(getSkillsDir(), skillName, "SKILL.md"), deps, {
		forceInstall: true,
		source: "installed",
	});
	if (result === "failed") {
		throw new Error(`Skill graph reconciliation failed for ${skillName}`);
	}
}
async function onSkillUninstalling(skillName: string): Promise<void> {
	const accessor = getAccessorSafe();
	if (!accessor) return;

	await withSkillReconciliationLock(getAgentsDir(), skillName, async () => {
		const result = await uninstallSkillNode({ skillName }, accessor);
		if (result.removed) {
			logger.info("skills", "Graph node removed for skill", {
				skill: skillName,
				entityId: result.entityId,
			});
		}
	});
}

export function mountSkillsRoutes(app: Hono, _authMode: AuthMode = "local"): void {
	app.get("/api/skills", (c) => {
		try {
			const skills = listInstalledSkills();
			return c.json({ skills, count: skills.length });
		} catch (e) {
			logger.error("skills", "Error listing skills", e as Error);
			return c.json({
				skills: [],
				count: 0,
				error: "Failed to list skills",
			});
		}
	});
	app.get("/api/skills/browse", async (c) => {
		const [skillsShCatalog, clawhub, signetSkills] = await Promise.all([
			fetchCatalog(),
			fetchClawhubCatalog(),
			Promise.resolve(listSignetOfficialSkills()),
		]);
		const installed = listInstalledSkills().map((s) => s.name);
		const signetNames = new Set(signetSkills.map((s) => s.name));

		const skillsShResults: SkillBrowseResult[] = skillsShCatalog.map((s) =>
			createSkillBrowseResult({
				name: s.name,
				fullName: `${s.source}@${s.skillId}`,
				installs: formatInstalls(s.installs),
				installsRaw: s.installs,
				popularityScore: calculateSkillPopularity({ installsRaw: s.installs }),
				description: "",
				installed: installed.includes(s.name),
				provider: "skills.sh" as const,
				category: inferSkillCategory(`${s.name} ${s.skillId} ${s.source}`),
				downloads: s.installs,
				maintainer: s.source.split("/")[0] || undefined,
			}),
		);

		const clawhubResults: SkillBrowseResult[] = clawhub.items.map((s) =>
			createSkillBrowseResult({
				name: s.slug,
				fullName: `clawhub@${s.slug}`,
				installs: formatInstalls(s.stats.installsAllTime),
				installsRaw: s.stats.installsAllTime,
				popularityScore: calculateSkillPopularity({
					installsRaw: s.stats.installsAllTime,
					stars: s.stats.stars,
				}),
				description: s.summary,
				installed: installed.includes(s.slug),
				provider: "clawhub" as const,
				category: inferSkillCategory(`${s.slug} ${s.summary} ${s.tags.latest}`),
				stars: s.stats.stars,
				downloads: s.stats.downloads,
				versions: s.stats.versions,
				author: s.displayName,
				maintainer: s.displayName,
			}),
		);
		const external = dedupeSkillBrowseResults([...skillsShResults, ...clawhubResults]).filter(
			(s) => !signetNames.has(s.name),
		);
		const results = dedupeSkillBrowseResults([...signetSkills, ...external]).sort(
			(a, b) => b.popularityScore - a.popularityScore,
		);
		return c.json({ results, total: results.length });
	});
	app.get("/api/skills/search", async (c) => {
		const query = c.req.query("q");
		if (!query) {
			return c.json({ results: [], error: "Query parameter q is required" }, 400);
		}

		logger.info("skills", "Searching skills", { query });
		const installed = listInstalledSkills().map((s) => s.name);
		const lowerQuery = query.toLowerCase();
		const unavailable: string[] = [];
		const [skillsShResults, clawhubFiltered] = await Promise.all([
			(async (): Promise<SkillBrowseResult[]> => {
				try {
					const res = await fetchCatalogUrl(
						`https://skills.sh/api/search?q=${encodeURIComponent(query)}`,
						CATALOG_FETCH_TIMEOUT_MS,
					);
					if (!res.ok) throw new Error(`skills.sh returned ${res.status}`);
					const data = await readCatalogResponseJson<{
						skills: Array<{
							id: string;
							skillId: string;
							name: string;
							installs: number;
							source: string;
						}>;
					}>(res);
					return (data.skills ?? []).map((s) =>
						createSkillBrowseResult({
							name: s.name,
							fullName: `${s.source}@${s.skillId}`,
							installs: formatInstalls(s.installs),
							installsRaw: s.installs,
							popularityScore: calculateSkillPopularity({ installsRaw: s.installs }),
							description: "",
							installed: installed.includes(s.name),
							provider: "skills.sh" as const,
							category: inferSkillCategory(`${s.name} ${s.skillId} ${s.source}`),
							downloads: s.installs,
							maintainer: s.source.split("/")[0] || undefined,
						}),
					);
				} catch (err) {
					logger.error("skills", "skills.sh search failed", err as Error);
					unavailable.push("skills.sh");
					return [];
				}
			})(),
			(async (): Promise<SkillBrowseResult[]> => {
				const catalog = await fetchClawhubCatalog();
				if (!catalog.answered) unavailable.push("ClawHub");
				return catalog.items
					.filter(
						(s) =>
							s.slug.toLowerCase().includes(lowerQuery) ||
							s.displayName.toLowerCase().includes(lowerQuery) ||
							s.summary.toLowerCase().includes(lowerQuery),
					)
					.map((s) =>
						createSkillBrowseResult({
							name: s.slug,
							fullName: `clawhub@${s.slug}`,
							installs: formatInstalls(s.stats.installsAllTime),
							installsRaw: s.stats.installsAllTime,
							popularityScore: calculateSkillPopularity({
								installsRaw: s.stats.installsAllTime,
								stars: s.stats.stars,
							}),
							description: s.summary,
							installed: installed.includes(s.slug),
							provider: "clawhub" as const,
							category: inferSkillCategory(`${s.slug} ${s.summary} ${s.tags.latest}`),
							stars: s.stats.stars,
							downloads: s.stats.downloads,
							versions: s.stats.versions,
							author: s.displayName,
							maintainer: s.displayName,
						}),
					);
			})(),
		]);
		const signetFiltered = listSignetOfficialSkills().filter(
			(s) => s.name.toLowerCase().includes(lowerQuery) || s.description.toLowerCase().includes(lowerQuery),
		);
		const signetNames = new Set(signetFiltered.map((s) => s.name));
		const external = dedupeSkillBrowseResults([...skillsShResults, ...clawhubFiltered]).filter(
			(s) => !signetNames.has(s.name),
		);
		const results = dedupeSkillBrowseResults([...signetFiltered, ...external]).sort(
			(a, b) => b.popularityScore - a.popularityScore,
		);
		return c.json({ results, unavailable });
	});
	app.get("/api/skills/:name", async (c) => {
		const name = c.req.param("name");
		if (!isSkillName(name)) {
			return c.json({ error: "Invalid skill name" }, 400);
		}
		const skillMdPath = join(getSkillsDir(), name, "SKILL.md");
		if (existsSync(skillMdPath)) {
			try {
				const content = readFileSync(skillMdPath, "utf-8");
				const meta = parseSkillFrontmatter(content);
				return c.json({
					name,
					...meta,
					path: join(getSkillsDir(), name),
					content,
				});
			} catch (e) {
				logger.error("skills", "Error reading skill", e as Error);
				return c.json({ error: "Failed to read skill" }, 500);
			}
		}
		const signetDir = getSignetSkillsSourceDir();
		if (signetDir) {
			const signetSkillPath = join(signetDir, name, "SKILL.md");
			if (existsSync(signetSkillPath)) {
				try {
					const content = readFileSync(signetSkillPath, "utf-8");
					const meta = parseSkillFrontmatter(content);
					return c.json({
						name,
						...meta,
						content,
						official: true,
					});
				} catch (e) {
					logger.error("skills", "Error reading signet skill", e as Error);
				}
			}
		}
		const source = c.req.query("source");
		const repo = source ? source.split("@")[0] : catalogCache.find((s) => s.name === name)?.source;

		if (repo) {
			try {
				const treeRes = await fetchCatalogUrl(
					`https://api.github.com/repos/${repo}/git/trees/main?recursive=1`,
					CATALOG_FETCH_TIMEOUT_MS,
					{ Accept: "application/vnd.github.v3+json" },
				);
				if (treeRes.ok) {
					const tree = await readCatalogResponseJson<{
						tree: { path: string }[];
					}>(treeRes);
					const needle = `${name}/SKILL.md`;
					const match = tree.tree.find((t) => t.path.endsWith(needle));
					if (match) {
						const rawUrl = `https://raw.githubusercontent.com/${repo}/main/${match.path}`;
						const mdRes = await fetchCatalogUrl(rawUrl, CATALOG_FETCH_TIMEOUT_MS);
						if (mdRes.ok) {
							const content = await readCatalogResponseText(mdRes);
							const meta = parseSkillFrontmatter(content);
							return c.json({ name, ...meta, content });
						}
					}
				}
			} catch (e) {
				logger.warn("skills", "GitHub SKILL.md fetch failed", {
					name,
					error: (e as Error).message,
				});
			}
		}

		return c.json({ error: `Skill '${name}' not found` }, 404);
	});
	app.post("/api/skills/install", async (c) => {
		let body: { name?: string; source?: string } = {};
		try {
			body = await jsonBody(c)();
		} catch {
			return c.json({ error: "Invalid JSON body" }, 400);
		}

		const { name, source } = body;
		if (!name) {
			return c.json({ error: "name is required" }, 400);
		}
		if (!/^[\w\-./]+$/.test(name)) {
			return c.json({ error: "Invalid skill name" }, 400);
		}

		const plan = buildSkillInstallPlan(name, source);
		logger.info("skills", "Installing skill", { name, source, plan });

		if (plan.kind === "skills-cli" && process.env.SIGNET_TEST_DISABLE_SKILLS_INSTALL === "1") {
			return c.json({ success: false, error: "Skill installation disabled for test" }, 503);
		}

		const result =
			plan.kind === "clawhub" ? await installClawhubSkill(plan.slug) : await installRepositorySkills(plan.args);
		if (!result.success) {
			logger.error("skills", "Skill install failed", undefined, { name, source, error: result.error });
			return c.json({ success: false, error: result.error }, 500);
		}

		logger.info("skills", "Skill installed", { name, paths: result.paths });
		for (const path of result.paths) {
			onSkillInstalled(basename(path)).catch((e) => {
				logger.error("skills", "Post-install graph hook failed", e as Error);
			});
		}
		return c.json({
			success: true,
			name: plan.kind === "clawhub" ? plan.slug : name,
			output: result.output,
			paths: result.paths,
		});
	});
	app.delete("/api/skills/:name", async (c) => {
		const name = c.req.param("name");
		if (!isSkillName(name)) {
			return c.json({ error: "Invalid skill name" }, 400);
		}

		const skillDir = join(getSkillsDir(), name);
		if (!existsSync(skillDir)) {
			return c.json({ error: `Skill '${name}' not found` }, 404);
		}

		try {
			await onSkillUninstalling(name);
			rmSync(skillDir, { recursive: true, force: true });
			logger.info("skills", "Skill removed", { name });
			return c.json({ success: true, name, message: `Removed ${name}` });
		} catch (e) {
			logger.error("skills", "Error removing skill", e as Error);
			return c.json({ success: false, error: "Failed to remove skill" }, 500);
		}
	});
}
