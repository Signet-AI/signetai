import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
	buildSkillInstallPlan,
	fetchCatalogUrl,
	formatInstalls,
	listInstalledSkills,
	mountSkillsRoutes,
	parseSkillFrontmatter,
	readCatalogResponseJson,
	readCatalogResponseText,
	validateClawhubZipEntryMetadata,
	validateExtractedSkillTree,
} from "./skills";

describe("repo skills frontmatter", () => {
	const skillsRoot = join(__dirname, "..", "..", "..", "..", "..", "skills");
	const hasSkillsDir = existsSync(skillsRoot);

	it.skipIf(!hasSkillsDir)("all skills have parseable SKILL.md with name and description", () => {
		const dirs = readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());
		expect(dirs.length).toBeGreaterThan(0);

		for (const dir of dirs) {
			const skillMd = join(skillsRoot, dir.name, "SKILL.md");
			if (!existsSync(skillMd)) continue;

			const content = readFileSync(skillMd, "utf-8");
			const meta = parseSkillFrontmatter(content);
			expect(meta.description.length, `${dir.name} should have a description`).toBeGreaterThan(0);
		}
	});

	it.skipIf(!hasSkillsDir)("no skill has last_verified as a top-level frontmatter key", () => {
		const dirs = readdirSync(skillsRoot, { withFileTypes: true }).filter((d) => d.isDirectory());

		for (const dir of dirs) {
			const skillMd = join(skillsRoot, dir.name, "SKILL.md");
			if (!existsSync(skillMd)) continue;

			const content = readFileSync(skillMd, "utf-8");
			const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
			if (!fmMatch) continue;
			const lines = fmMatch[1].split("\n");
			for (const line of lines) {
				if (/^last_verified:/.test(line)) {
					throw new Error(`${dir.name}/SKILL.md has top-level last_verified — move it under metadata:`);
				}
			}
		}
	});

	it.skipIf(!hasSkillsDir)("builtin skills have builtin: true in frontmatter", () => {
		const expectedBuiltin = ["dreaming", "memory-debug", "onboarding", "recall", "remember", "signet"];

		for (const name of expectedBuiltin) {
			const skillMd = join(skillsRoot, name, "SKILL.md");
			if (!existsSync(skillMd)) continue;

			const content = readFileSync(skillMd, "utf-8");
			expect(/^builtin:\s*true$/m.test(content), `${name} should have builtin: true`).toBe(true);
		}
	});

	it.skipIf(!hasSkillsDir)("non-builtin skills do not have builtin: true", () => {
		const nonBuiltin = ["agent-architect", "skill-creator", "web-search"];

		for (const name of nonBuiltin) {
			const skillMd = join(skillsRoot, name, "SKILL.md");
			if (!existsSync(skillMd)) continue;

			const content = readFileSync(skillMd, "utf-8");
			expect(/^builtin:\s*true$/m.test(content), `${name} should not have builtin: true`).toBe(false);
		}
	});
});

describe("parseSkillFrontmatter", () => {
	it("parses valid frontmatter with all fields", () => {
		const content = `---
description: A test skill
version: 1.0.0
author: test-author
license: MIT
user_invocable: true
arg_hint: <query>
---

# Skill content here`;

		const meta = parseSkillFrontmatter(content);
		expect(meta.description).toBe("A test skill");
		expect(meta.version).toBe("1.0.0");
		expect(meta.author).toBe("test-author");
		expect(meta.license).toBe("MIT");
		expect(meta.user_invocable).toBe(true);
		expect(meta.arg_hint).toBe("<query>");
	});

	it("returns empty description when no frontmatter present", () => {
		const content = "# Just a markdown file\n\nNo frontmatter here.";
		const meta = parseSkillFrontmatter(content);
		expect(meta.description).toBe("");
		expect(meta.version).toBeUndefined();
		expect(meta.author).toBeUndefined();
	});

	it("handles partial frontmatter fields", () => {
		const content = `---
description: Only description
---

Body text`;

		const meta = parseSkillFrontmatter(content);
		expect(meta.description).toBe("Only description");
		expect(meta.version).toBeUndefined();
		expect(meta.author).toBeUndefined();
		expect(meta.license).toBeUndefined();
		expect(meta.user_invocable).toBe(false);
		expect(meta.arg_hint).toBeUndefined();
	});

	it("strips surrounding quotes from values", () => {
		const content = `---
description: "quoted description"
author: 'single-quoted'
---`;

		const meta = parseSkillFrontmatter(content);
		expect(meta.description).toBe("quoted description");
		expect(meta.author).toBe("single-quoted");
	});

	it("parses optional verified and permissions metadata", () => {
		const content = `---
description: metadata skill
verified: true
permissions: [network, filesystem]
---`;

		const meta = parseSkillFrontmatter(content);
		expect(meta.verified).toBe(true);
		expect(meta.permissions).toEqual(["network", "filesystem"]);
	});

	it("parses frontmatter with metadata block (last_verified under metadata)", () => {
		const content = `---
name: web-search
description: "Search the web"
metadata:
  last_verified: 2026-03-21
---

# Web Search`;

		const meta = parseSkillFrontmatter(content);
		expect(meta.description).toBe("Search the web");
	});

	it("parses builtin flag via regex", () => {
		const builtin = `---
name: remember
description: Save to memory
builtin: true
user_invocable: false
---`;

		const notBuiltin = `---
name: web-search
description: Search the web
---`;

		expect(/^builtin:\s*true$/m.test(builtin)).toBe(true);
		expect(/^builtin:\s*true$/m.test(notBuiltin)).toBe(false);

		const meta = parseSkillFrontmatter(builtin);
		expect(meta.description).toBe("Save to memory");
		expect(meta.user_invocable).toBe(false);
	});

	it("parses multiline YAML description using > folded scalar", () => {
		const content = `---
name: agent-architect
description: >
  Design agents with genuine humanity — craft SOUL.md, IDENTITY.md, USER.md,
  and AGENTS.md files that produce agents people actually connect with.
metadata:
  last_verified: 2026-03-21
---

# Agent Architect`;

		const meta = parseSkillFrontmatter(content);
		expect(meta.description).toBe(
			"Design agents with genuine humanity — craft SOUL.md, IDENTITY.md, USER.md, and AGENTS.md files that produce agents people actually connect with.",
		);
	});

	it("parses multiline YAML description using | literal scalar", () => {
		const content = `---
name: shorts
description: |
  First line of the description.
  Second line stays separate.
version: 2.0.0
---`;

		const meta = parseSkillFrontmatter(content);
		expect(meta.description).toBe("First line of the description.\nSecond line stays separate.");
		expect(meta.version).toBe("2.0.0");
	});

	it("does not read the next key as an empty field's value", () => {
		const meta = parseSkillFrontmatter("---\nauthor:\ndescription: Real description\n---");
		expect(meta.author).toBeUndefined();
		expect(meta.description).toBe("Real description");
	});

	it("ignores metadata block keys when parsing top-level fields", () => {
		const content = `---
name: test-skill
description: "A skill with nested metadata"
metadata:
  last_verified: 2026-03-21
  custom_key: custom_value
---`;

		const meta = parseSkillFrontmatter(content);
		expect(meta.description).toBe("A skill with nested metadata");
		expect(meta.version).toBeUndefined();
	});
});

describe("formatInstalls", () => {
	it("returns raw number for values under 1000", () => {
		expect(formatInstalls(0)).toBe("0");
		expect(formatInstalls(1)).toBe("1");
		expect(formatInstalls(999)).toBe("999");
	});

	it("formats thousands with K suffix", () => {
		expect(formatInstalls(1000)).toBe("1.0K");
		expect(formatInstalls(1500)).toBe("1.5K");
		expect(formatInstalls(999999)).toBe("1000.0K");
	});

	it("formats millions with M suffix", () => {
		expect(formatInstalls(1000000)).toBe("1.0M");
		expect(formatInstalls(1500000)).toBe("1.5M");
	});
});

describe("listInstalledSkills", () => {
	const tmpAgentsDir = join(tmpdir(), `signet-test-agents-${process.pid}`);
	const tmpSkillsDir = join(tmpAgentsDir, "skills");
	let origSignetPath: string | undefined;

	beforeEach(() => {
		origSignetPath = process.env.SIGNET_PATH;
		process.env.SIGNET_PATH = tmpAgentsDir;
		mkdirSync(tmpSkillsDir, { recursive: true });
	});

	afterEach(() => {
		if (origSignetPath === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = origSignetPath;
		if (existsSync(tmpAgentsDir)) {
			rmSync(tmpAgentsDir, { recursive: true, force: true });
		}
	});

	it("returns empty array when skills dir has no subdirs", () => {
		const result = listInstalledSkills();
		expect(result).toEqual([]);
	});

	it("returns empty array when skills dir does not exist", () => {
		rmSync(tmpSkillsDir, { recursive: true, force: true });
		const result = listInstalledSkills();
		expect(result).toEqual([]);
	});

	it("skips directories without SKILL.md", () => {
		mkdirSync(join(tmpSkillsDir, "no-skillmd"), { recursive: true });
		writeFileSync(join(tmpSkillsDir, "no-skillmd", "README.md"), "# Hello");
		const result = listInstalledSkills();
		expect(result).toEqual([]);
	});

	it("returns skills with parsed metadata", () => {
		const skillDir = join(tmpSkillsDir, "my-skill");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			`---
description: My cool skill
version: 2.0.0
user_invocable: true
---

# My Skill`,
		);

		const result = listInstalledSkills();
		expect(result).toHaveLength(1);
		expect(result[0].name).toBe("my-skill");
		expect(result[0].description).toBe("My cool skill");
		expect(result[0].version).toBe("2.0.0");
		expect(result[0].user_invocable).toBe(true);
		expect(result[0].path).toBe(skillDir);
	});

	it("handles mix of valid and invalid skill dirs", () => {
		const validDir = join(tmpSkillsDir, "valid-skill");
		mkdirSync(validDir, { recursive: true });
		writeFileSync(
			join(validDir, "SKILL.md"),
			`---
description: Valid
---`,
		);
		mkdirSync(join(tmpSkillsDir, "empty-dir"), { recursive: true });

		const result = listInstalledSkills();
		expect(result).toHaveLength(1);
		expect(result[0].name).toBe("valid-skill");
	});
});

describe("skills routes", () => {
	const tmpAgentsDir = join(tmpdir(), `signet-route-test-${process.pid}`);
	const skillsDir = join(tmpAgentsDir, "skills");
	let origSignetPath: string | undefined;
	let app: Hono;

	beforeEach(() => {
		origSignetPath = process.env.SIGNET_PATH;
		process.env.SIGNET_PATH = tmpAgentsDir;

		mkdirSync(skillsDir, { recursive: true });
		const testSkillDir = join(skillsDir, "test-skill");
		mkdirSync(testSkillDir, { recursive: true });
		writeFileSync(
			join(testSkillDir, "SKILL.md"),
			`---
description: A test skill
version: 1.0.0
user_invocable: true
---

# Test Skill

This is a test skill.`,
		);

		app = new Hono();
		mountSkillsRoutes(app);
	});

	afterEach(() => {
		if (origSignetPath === undefined) delete process.env.SIGNET_PATH;
		else process.env.SIGNET_PATH = origSignetPath;
		if (existsSync(tmpAgentsDir)) {
			rmSync(tmpAgentsDir, { recursive: true, force: true });
		}
	});

	it("GET /api/skills lists installed skills from fixture", async () => {
		const res = await app.request("/api/skills");
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.count).toBe(1);
		expect(body.skills).toHaveLength(1);
		expect(body.skills[0].name).toBe("test-skill");
		expect(body.skills[0].description).toBe("A test skill");
	});

	it("GET /api/skills returns empty when no skills installed", async () => {
		rmSync(skillsDir, { recursive: true, force: true });
		const res = await app.request("/api/skills");
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.count).toBe(0);
		expect(body.skills).toEqual([]);
	});

	it("GET /api/skills/:name returns skill content from fixture", async () => {
		const res = await app.request("/api/skills/test-skill");
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.name).toBe("test-skill");
		expect(body.description).toBe("A test skill");
		expect(body.version).toBe("1.0.0");
		expect(body.content).toContain("# Test Skill");
	});

	it("GET /api/skills/:name returns 400 for path traversal", async () => {
		const res = await app.request("/api/skills/..%2F..%2Fetc");
		expect(res.status).toBe(400);
	});

	it("GET /api/skills/:name returns 404 for missing skill", async () => {
		const res = await app.request("/api/skills/nonexistent-skill-xyz");
		expect(res.status).toBe(404);
	});

	it("DELETE /api/skills/:name removes skill from fixture", async () => {
		const res = await app.request("/api/skills/test-skill", {
			method: "DELETE",
		});
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.success).toBe(true);
		expect(body.name).toBe("test-skill");
		expect(existsSync(join(skillsDir, "test-skill"))).toBe(false);
	});

	it("DELETE /api/skills/:name rejects path traversal", async () => {
		const res = await app.request("/api/skills/..%2Ffoo", {
			method: "DELETE",
		});
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.error).toBe("Invalid skill name");
	});

	it("DELETE /api/skills/:name returns 404 for missing skill", async () => {
		const res = await app.request("/api/skills/does-not-exist", {
			method: "DELETE",
		});
		expect(res.status).toBe(404);
	});

	it("POST /api/skills/install rejects missing name", async () => {
		const res = await app.request("/api/skills/install", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		});
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.error).toBe("name is required");
	});

	it("POST /api/skills/install rejects invalid name characters", async () => {
		const res = await app.request("/api/skills/install", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "skill; rm -rf /" }),
		});
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.error).toBe("Invalid skill name");
	});

	it("GET /api/skills/search returns 400 without query", async () => {
		const res = await app.request("/api/skills/search");
		expect(res.status).toBe(400);
		const body = await res.json();
		expect(body.error).toContain("Query parameter q is required");
	});

	it("bounds external skill fetches with abort signals", async () => {
		const originalFetch = globalThis.fetch;
		const calls: Array<{ url: string; signal: AbortSignal | undefined }> = [];
		globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
			const url = typeof input === "string" ? input : input.toString();
			calls.push({ url, signal: init?.signal as AbortSignal | undefined });

			if (url.startsWith("https://skills.sh/api/search")) {
				return new Response(JSON.stringify({ skills: [] }), { status: 200 });
			}
			if (url.startsWith("https://clawhub.ai/api/v1/skills")) {
				return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
			}
			if (url.startsWith("https://api.github.com/")) {
				return new Response(JSON.stringify({ tree: [{ path: "remote-skill/SKILL.md" }] }), { status: 200 });
			}
			if (url.startsWith("https://raw.githubusercontent.com/")) {
				return new Response("---\ndescription: Remote skill\n---\n", { status: 200 });
			}
			return new Response("not a zip", { status: 200 });
		}) as unknown as typeof fetch;

		try {
			await app.request("/api/skills/search?q=remote");
			await app.request("/api/skills/remote-skill?source=owner/repo");
			await app.request("/api/skills/install", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "remote-skill", source: "clawhub@remote-skill" }),
			});
		} finally {
			globalThis.fetch = originalFetch;
		}

		const externalUrls = [
			"https://clawhub.ai/api/v1/download?slug=remote-skill",
			"https://skills.sh/api/search?q=remote",
			"https://api.github.com/repos/owner/repo/git/trees/main?recursive=1",
			"https://raw.githubusercontent.com/owner/repo/main/remote-skill/SKILL.md",
		];
		for (const url of externalUrls) {
			const call = calls.find((entry) => entry.url === url);
			expect(call, `expected bounded fetch for ${url}`).toBeDefined();
			expect(call?.signal, `expected abort signal for ${url}`).toBeDefined();
		}
	});

	it("aborts a stalled catalog fetch at its deadline", async () => {
		const originalFetch = globalThis.fetch;
		let signal: AbortSignal | undefined;
		globalThis.fetch = mock((_input: string | URL | Request, init?: RequestInit) => {
			signal = init?.signal as AbortSignal | undefined;
			return new Promise<Response>((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		}) as unknown as typeof fetch;

		try {
			await expect(fetchCatalogUrl("https://skills.example.invalid", 5)).rejects.toThrow("aborted");
			expect(signal?.aborted).toBe(true);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("keeps the deadline active while consuming a catalog response body", async () => {
		const originalFetch = globalThis.fetch;
		let signal: AbortSignal | undefined;
		globalThis.fetch = mock(async (_input: string | URL | Request, init?: RequestInit) => {
			signal = init?.signal as AbortSignal | undefined;
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("partial"));
					signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
				},
			});
			return new Response(body, { status: 200 });
		}) as unknown as typeof fetch;

		try {
			const response = await fetchCatalogUrl("https://skills.example.invalid", 5);
			await expect(readCatalogResponseText(response)).rejects.toThrow("aborted");
			expect(signal?.aborted).toBe(true);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("rejects an oversized text response while it is still streaming", async () => {
		const limit = 1024;
		let pulls = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulls += 1;
				if (pulls === 1) {
					controller.enqueue(new Uint8Array(limit));
					return;
				}
				controller.enqueue(new Uint8Array(1));
			},
			cancel() {
				cancelled = true;
			},
		});

		await expect(readCatalogResponseText(new Response(body), limit)).rejects.toThrow("catalog response too large");
		expect(pulls).toBe(2);
		expect(cancelled).toBe(true);
	});

	it("rejects an oversized JSON response before parsing", async () => {
		const limit = 1024;
		const response = new Response("not valid JSON", {
			status: 200,
			headers: { "content-length": String(limit + 1) },
		});

		await expect(readCatalogResponseJson(response, limit)).rejects.toThrow("catalog response too large");
	});

	it("preserves normal bounded text and JSON responses", async () => {
		expect(await readCatalogResponseText(new Response("catalog entry"))).toBe("catalog entry");
		expect(await readCatalogResponseJson<{ skills: string[] }>(new Response('{"skills":["remote"]}'))).toEqual({
			skills: ["remote"],
		});
	});

	it("preserves downstream body and parse errors", async () => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(new Error("catalog body failed"));
			},
		});
		await expect(readCatalogResponseText(new Response(body))).rejects.toThrow("catalog body failed");
		await expect(readCatalogResponseJson(new Response("{"))).rejects.toThrow(SyntaxError);
	});

	it("routes every external catalog/document body through the shared bounded reader", () => {
		const source = readFileSync(join(__dirname, "skills.ts"), "utf-8");
		expect(source).not.toContain("await res.text()");
		expect(source).not.toContain("await res.json()");
		expect(source).not.toContain("await treeRes.json()");
		expect(source).not.toContain("await mdRes.text()");
		expect(source).toContain("readCatalogResponseText(res)");
		expect(source).toContain("readCatalogResponseText(mdRes)");
		expect(source).toContain("readCatalogResponseJson<");
	});

	it("POST /api/skills/install accepts valid name with source", async () => {
		const prevDisableInstall = process.env.SIGNET_TEST_DISABLE_SKILLS_INSTALL;
		process.env.SIGNET_TEST_DISABLE_SKILLS_INSTALL = "1";
		try {
			const res = await app.request("/api/skills/install", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: "web-search", source: "Signet-AI/signetai" }),
			});
			expect(res.status).not.toBe(400);
		} finally {
			if (prevDisableInstall === undefined) {
				Reflect.deleteProperty(process.env as Record<string, string | undefined>, "SIGNET_TEST_DISABLE_SKILLS_INSTALL");
			} else {
				process.env.SIGNET_TEST_DISABLE_SKILLS_INSTALL = prevDisableInstall;
			}
		}
	});

	it("POST /api/skills/install rejects invalid JSON body", async () => {
		const res = await app.request("/api/skills/install", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "not json",
		});
		expect(res.status).toBe(400);
	});
	it.skipIf(!existsSync(join(__dirname, "..", "..", "..", "..", "..", "skills")))(
		"GET /api/skills/browse includes signet provider skills",
		async () => {
			const res = await app.request("/api/skills/browse");
			expect(res.status).toBe(200);
			const body = await res.json();
			const signetSkills = body.results.filter((s: { provider: string }) => s.provider === "signet");
			expect(signetSkills.length).toBeGreaterThan(0);
			const catalogKeys = new Set<string>();
			for (const skill of signetSkills) {
				expect(skill.fullName).toBe("Signet-AI/signetai");
				expect(skill.catalogKey).toBe(`signet:Signet-AI/signetai:${skill.name}`);
				expect(catalogKeys.has(skill.catalogKey)).toBe(false);
				catalogKeys.add(skill.catalogKey);
				expect(skill.official).toBe(true);
			}
			const builtins = signetSkills.filter((s: { builtin: boolean }) => s.builtin);
			expect(builtins.length).toBeGreaterThan(0);
		},
	);
});

describe("install command args", () => {
	const PLACEMENT = ["--project", "--agent", "universal", "--copy", "--yes"];

	it("constructs --skill flag for repo sources", () => {
		expect(buildSkillInstallPlan("web-search", "Signet-AI/signetai")).toEqual({
			kind: "skills-cli",
			pkg: "Signet-AI/signetai",
			args: ["add", "Signet-AI/signetai", ...PLACEMENT, "--skill", "web-search"],
		});
	});

	it("does not add --skill when source equals name", () => {
		expect(buildSkillInstallPlan("browser-use", "browser-use")).toEqual({
			kind: "skills-cli",
			pkg: "browser-use",
			args: ["add", "browser-use", ...PLACEMENT],
		});
	});

	it("routes ClawHub sources through the ClawHub installer", () => {
		expect(buildSkillInstallPlan("some-skill", "clawhub@some-skill")).toEqual({
			kind: "clawhub",
			slug: "some-skill",
		});
	});

	it("keeps skills.sh owner/repo@skill sources on the skills CLI path", () => {
		expect(buildSkillInstallPlan("web-search", "inference-skills/skills@web-search")).toEqual({
			kind: "skills-cli",
			pkg: "inference-skills/skills@web-search",
			args: ["add", "inference-skills/skills@web-search", ...PLACEMENT],
		});
	});
});

describe("ClawHub skill archive validation", () => {
	const tmpRoot = join(tmpdir(), `signet-clawhub-validate-${process.pid}`);

	afterEach(() => {
		rmSync(tmpRoot, { recursive: true, force: true });
	});

	it("accepts regular files and directories", async () => {
		const root = join(tmpRoot, "valid");
		mkdirSync(join(root, "references"), { recursive: true });
		writeFileSync(join(root, "SKILL.md"), "# Valid\n");
		writeFileSync(join(root, "references", "README.md"), "# Reference\n");

		expect(await validateExtractedSkillTree(root)).toEqual({ ok: true });
	});

	it("accepts regular file metadata before extraction", () => {
		expect(
			validateClawhubZipEntryMetadata({
				fileName: "references/README.md",
				externalFileAttributes: 0o100644 << 16,
				versionMadeBy: 3 << 8,
			}),
		).toEqual({ ok: true, path: "references/README.md", kind: "file" });
	});

	it("accepts directory metadata before extraction", () => {
		expect(
			validateClawhubZipEntryMetadata({
				fileName: "references/",
				externalFileAttributes: 0o40755 << 16,
				versionMadeBy: 3 << 8,
			}),
		).toEqual({ ok: true, path: "references", kind: "directory" });
	});

	it("rejects symlink metadata before extraction", () => {
		expect(
			validateClawhubZipEntryMetadata({
				fileName: "SKILL.md",
				externalFileAttributes: 0o120777 << 16,
				versionMadeBy: 3 << 8,
			}),
		).toEqual({ ok: false, error: "ClawHub zip contains unsupported entry types" });
	});

	it("rejects traversal paths before extraction", () => {
		expect(
			validateClawhubZipEntryMetadata({
				fileName: "refs/../../SKILL.md",
				externalFileAttributes: 0o100644 << 16,
				versionMadeBy: 3 << 8,
			}),
		).toEqual({ ok: false, error: "ClawHub zip contains unsafe paths" });
	});

	it("rejects oversized entries before extraction", () => {
		expect(
			validateClawhubZipEntryMetadata({
				fileName: "large.bin",
				externalFileAttributes: 0o100644 << 16,
				uncompressedSize: 26 * 1024 * 1024,
				versionMadeBy: 3 << 8,
			}),
		).toEqual({ ok: false, error: "ClawHub zip entry is too large" });
	});

	it("rejects symbolic links before copying into the skills directory", async () => {
		const root = join(tmpRoot, "symlink");
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "target.md"), "# Target\n");
		symlinkSync("target.md", join(root, "SKILL.md"));

		expect(await validateExtractedSkillTree(root)).toEqual({
			ok: false,
			error: "Skill package root SKILL.md must be a regular file",
		});
	});
});

describe("skills catalog availability", () => {
	const app = new Hono();
	mountSkillsRoutes(app);
	const originalFetch = globalThis.fetch;
	let clock = Date.now();

	const item = (slug: string) => ({
		slug,
		displayName: slug,
		summary: "",
		tags: { latest: "1" },
		stats: { downloads: 1, installsAllTime: 1, stars: 0, versions: 1 },
	});

	async function search(clawhub: (cursor: string | null) => Response) {
		globalThis.fetch = mock(async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : input);
			return url.hostname === "clawhub.ai" ? clawhub(url.searchParams.get("cursor")) : Response.json({ skills: [] });
		}) as unknown as typeof fetch;
		const res = await app.request("/api/skills/search?q=probe");
		return (await res.json()) as { results: Array<{ name: string }>; unavailable: string[] };
	}

	const found = (body: { results: Array<{ name: string }> }) => body.results.map((result) => result.name);

	beforeEach(() => {
		clock += 3_600_000;
		setSystemTime(new Date(clock));
	});
	afterEach(() => {
		globalThis.fetch = originalFetch;
		setSystemTime();
	});

	it("reports a registry that answers with nothing as available", async () => {
		const body = await search(() => Response.json({ items: [], nextCursor: null }));

		expect(body.unavailable).toEqual([]);
	});

	it("serves older cached items and reports the registry when a refresh fails", async () => {
		await search(() => Response.json({ items: [item("probe-cached")], nextCursor: null }));
		setSystemTime(new Date((clock += 3_600_000)));

		const body = await search(() => new Response("down", { status: 503 }));

		expect(found(body)).toEqual(["probe-cached"]);
		expect(body.unavailable).toEqual(["ClawHub"]);
	});

	it("keeps the pages before a failed one without caching them as the catalog", async () => {
		const partial = await search((cursor) =>
			cursor ? new Response("down", { status: 503 }) : Response.json({ items: [item("probe-first")], nextCursor: "2" }),
		);

		expect(found(partial)).toEqual(["probe-first"]);
		expect(partial.unavailable).toEqual(["ClawHub"]);

		const retried = await search(() => Response.json({ items: [item("probe-whole")], nextCursor: null }));

		expect(found(retried)).toEqual(["probe-whole"]);
		expect(retried.unavailable).toEqual([]);
	});

	it("reports pages cut off by the fetch deadline and does not cache them", async () => {
		const partial = await search(() => {
			setSystemTime(new Date((clock += 60_000)));
			return Response.json({ items: [item("probe-slow")], nextCursor: "2" });
		});
		expect(found(partial)).toEqual(["probe-slow"]);
		expect(partial.unavailable).toEqual(["ClawHub"]);

		const retried = await search(() => Response.json({ items: [item("probe-whole")], nextCursor: null }));
		expect(found(retried)).toEqual(["probe-whole"]);
		expect(retried.unavailable).toEqual([]);
	});

	it("keeps the complete cached catalog when a refresh ends early", async () => {
		await search(() => Response.json({ items: [item("probe-one"), item("probe-two")], nextCursor: null }));
		setSystemTime(new Date((clock += 3_600_000)));

		const body = await search((cursor) =>
			cursor ? new Response("down", { status: 503 }) : Response.json({ items: [item("probe-one")], nextCursor: "2" }),
		);

		expect(found(body).sort()).toEqual(["probe-one", "probe-two"]);
		expect(body.unavailable).toEqual(["ClawHub"]);
	});

	it("loads a catalog whose ten pages take longer than one page may", async () => {
		const body = await search((cursor) => {
			const page = Number(cursor ?? 1);
			setSystemTime(new Date((clock += 700)));
			return Response.json({ items: [item(`probe-${page}`)], nextCursor: page < 10 ? String(page + 1) : null });
		});

		expect(found(body)).toHaveLength(10);
		expect(body.unavailable).toEqual([]);
	});

	it("names every catalog it could not reach", async () => {
		globalThis.fetch = mock(async () => new Response("down", { status: 503 })) as unknown as typeof fetch;

		const res = await app.request("/api/skills/search?q=probe");

		expect(await res.json()).toMatchObject({ unavailable: ["skills.sh", "ClawHub"] });
	});
});

function fakeSkillsRunner(calls: string, exit = "exit 0"): string {
	return `#!/bin/sh
[ "$1" = --version ] && exit 0
echo "$@" >> "${calls}"
base="$PWD"
case " $* " in *" --global "*) base="$HOME" ;; esac
for name in \${SKILLS_FIXTURE-web-search}; do
	if [ "$name" = plainfile ]; then echo x > "$base/.agents/skills/$name"; continue; fi
	if [ "$name" = linked ]; then ln -s real "$base/.agents/skills/$name"; continue; fi
	mkdir -p "$base/.agents/skills/$name"
	[ "$name" = broken ] || printf -- '---\\ndescription: d\\n---\\n' > "$base/.agents/skills/$name/SKILL.md"
done
${exit}
`;
}

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) Reflect.deleteProperty(process.env, name);
	else process.env[name] = value;
}

const ONE_FILE_ZIP =
	"UEsDBBQAAAAAAAAAIVy1KAjrDwAAAA8AAAAIAAAAU0tJTEwubWQjIEZyb20gQ2xhd0h1YgpQSwECFAMUAAAAAAAAACFctSgI6w8AAAAPAAAACAAAAAAAAAAAAAAApIEAAAAAU0tJTEwubWRQSwUGAAAAAAEAAQA2AAAANQAAAAAA";

describe("installing an id that skill search prints", () => {
	const app = new Hono();
	mountSkillsRoutes(app);
	const originalFetch = globalThis.fetch;
	const originalPath = process.env.PATH;
	const originalHome = process.env.HOME;
	const originalWorkspace = process.env.SIGNET_PATH;
	const root = join(tmpdir(), `signet-skills-runner-${process.pid}`);
	const calls = join(root, "calls");

	beforeEach(() => {
		mkdirSync(root, { recursive: true });
		for (const name of ["npm", "pnpm", "yarn", "bun", "bunx"]) {
			writeFileSync(join(root, name), fakeSkillsRunner(calls), { mode: 0o755 });
		}
		process.env.PATH = `${root}:${originalPath}`;
		process.env.HOME = join(root, "home");
		process.env.SIGNET_PATH = join(root, "workspace");
	});
	afterEach(() => {
		restoreEnv("HOME", originalHome);
		restoreEnv("SIGNET_PATH", originalWorkspace);
		delete process.env.SKILLS_FIXTURE;
		process.env.PATH = originalPath;
		globalThis.fetch = originalFetch;
		rmSync(root, { recursive: true, force: true });
	});

	const install = (name: string, source: string) =>
		app.request("/api/skills/install", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name, source }),
		});

	it.skipIf(process.platform === "win32").each([
		["web-search", "acme/skills@web-search"],
		["web-search", "other/skills@web-search"],
		["dreaming", "Signet-AI/signetai@dreaming"],
	])("runs the skills runner for %s from %s only", async (name, source) => {
		const res = await install(name, source);

		expect(res.status).toBe(200);
		expect(readFileSync(calls, "utf8").trim()).toEndWith(
			`skills add ${source} --project --agent universal --copy --yes`,
		);
		expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(1);
	});

	const workspaceSkills = () => join(root, "workspace", "skills");
	const workspaceEntries = () => (existsSync(workspaceSkills()) ? readdirSync(workspaceSkills()).sort() : []);
	const listed = async () =>
		((await (await app.request("/api/skills")).json()) as { skills: Array<{ name: string }> }).skills
			.map((skill) => skill.name)
			.sort();

	it.skipIf(process.platform === "win32")(
		"installs every skill of a repository into the workspace and removes them from it",
		async () => {
			process.env.SKILLS_FIXTURE = "alpha beta";

			const res = await install("acme/skills", "acme/skills");

			expect(await res.json()).toMatchObject({
				success: true,
				paths: [join(workspaceSkills(), "alpha"), join(workspaceSkills(), "beta")],
			});
			expect(workspaceEntries()).toEqual(["alpha", "beta"]);
			expect(await listed()).toEqual(["alpha", "beta"]);
			expect(existsSync(join(root, "home", ".agents"))).toBe(false);
			expect((await app.request("/api/skills/alpha", { method: "DELETE" })).status).toBe(200);
			expect(await listed()).toEqual(["beta"]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"refuses the whole repository when one of its skill names is taken",
		async () => {
			process.env.SKILLS_FIXTURE = "alpha beta";
			mkdirSync(join(workspaceSkills(), "beta"), { recursive: true });
			writeFileSync(join(workspaceSkills(), "beta", "SKILL.md"), "# Mine\n");

			const res = await install("acme/skills", "acme/skills");

			expect(res.status).toBe(500);
			expect(await res.json()).toEqual({
				success: false,
				error: "A skill named beta is already installed. Remove it first: signet skill uninstall beta",
			});
			expect(workspaceEntries()).toEqual(["beta"]);
			expect(readFileSync(join(workspaceSkills(), "beta", "SKILL.md"), "utf8")).toBe("# Mine\n");
		},
	);

	it.skipIf(process.platform === "win32").each([
		["alpha two..dots", "two..dots"],
		["alpha .hidden", ".hidden"],
		["alpha a\\b", "a\\b"],
		["real linked", "linked is not a folder"],
		["alpha plainfile", "plainfile is not a folder"],
	])("refuses the whole batch %s before placing anything", async (fixture, named) => {
		process.env.SKILLS_FIXTURE = fixture;

		const res = await install("acme/skills", "acme/skills");

		expect(res.status).toBe(500);
		expect(((await res.json()) as { error: string }).error).toContain(named);
		expect(workspaceEntries()).toEqual([]);
	});

	it.skipIf(process.platform === "win32" || existsSync(tmpdir().toUpperCase()))(
		"refuses two skills whose names differ only in letter case",
		async () => {
			process.env.SKILLS_FIXTURE = "Alpha alpha";

			const res = await install("acme/skills", "acme/skills");

			expect(res.status).toBe(500);
			expect(((await res.json()) as { error: string }).error).toContain("two skills are named alpha");
			expect(workspaceEntries()).toEqual([]);
		},
	);

	it.skipIf(process.platform === "win32")("takes back what it placed when a later skill cannot be placed", async () => {
		process.env.SKILLS_FIXTURE = "alpha beta zeta";
		mkdirSync(workspaceSkills(), { recursive: true });
		symlinkSync(join(root, "missing"), join(workspaceSkills(), "zeta"));

		const res = await install("acme/skills", "acme/skills");

		expect(res.status).toBe(500);
		expect(workspaceEntries()).toEqual(["zeta"]);
	});

	it("applies one name rule to list, show and remove", async () => {
		for (const name of ["kept", "two..dots", ".hidden"]) {
			mkdirSync(join(workspaceSkills(), name), { recursive: true });
			writeFileSync(join(workspaceSkills(), name, "SKILL.md"), "---\ndescription: d\n---\n");
		}

		expect(await listed()).toEqual(["kept"]);
		for (const name of ["two..dots", ".hidden", "a\ntwo..dots"].map(encodeURIComponent)) {
			expect((await app.request(`/api/skills/${name}`)).status).toBe(400);
			expect((await app.request(`/api/skills/${name}`, { method: "DELETE" })).status).toBe(400);
		}
	});

	it.skipIf(process.platform === "win32").each([
		["the installer fails after writing", "alpha", "exit 1", ""],
		["the installer writes nothing", "", "exit 0", "produced no skill"],
		["one skill is not installable", "alpha broken", "exit 0", "SKILL.md"],
	])("leaves the workspace untouched when %s", async (_name, fixture, exit, error) => {
		process.env.SKILLS_FIXTURE = fixture;
		writeFileSync(join(root, "npm"), fakeSkillsRunner(calls, exit), { mode: 0o755 });
		for (const name of ["pnpm", "yarn", "bun", "bunx"]) {
			writeFileSync(join(root, name), fakeSkillsRunner(calls, exit), { mode: 0o755 });
		}

		const res = await install("acme/skills", "acme/skills");

		expect(res.status).toBe(500);
		expect(((await res.json()) as { error: string }).error).toContain(error);
		expect(workspaceEntries()).toEqual([]);
	});

	it("refuses a ClawHub id whose name is already installed and keeps the existing skill", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "signet-skills-taken-"));
		const previous = process.env.SIGNET_PATH;
		process.env.SIGNET_PATH = workspace;
		const skill = join(workspace, "skills", "web-search");
		const zip = Buffer.from(ONE_FILE_ZIP, "base64");
		globalThis.fetch = mock(async () => new Response(zip)) as unknown as typeof fetch;
		try {
			expect((await install("web-search", "clawhub@web-search")).status).toBe(200);
			expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("# From ClawHub\n");
			writeFileSync(join(skill, "SKILL.md"), "# Mine\n");

			const res = await install("web-search", "clawhub@web-search");

			expect(res.status).toBe(500);
			expect(await res.json()).toEqual({
				success: false,
				error: "A skill named web-search is already installed. Remove it first: signet skill uninstall web-search",
			});
			expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toBe("# Mine\n");
			expect(readdirSync(join(workspace, "skills"))).toEqual(["web-search"]);
		} finally {
			if (previous === undefined) Reflect.deleteProperty(process.env, "SIGNET_PATH");
			else process.env.SIGNET_PATH = previous;
			rmSync(workspace, { recursive: true, force: true });
		}
	});

	it("downloads a ClawHub id by its slug without the skills runner", async () => {
		const requested: string[] = [];
		globalThis.fetch = mock(async (input: string | URL | Request) => {
			requested.push(String(input));
			return new Response("missing", { status: 404 });
		}) as unknown as typeof fetch;

		await install("web-search", "clawhub@web-search");

		expect(requested).toEqual(["https://clawhub.ai/api/v1/download?slug=web-search"]);
		expect(existsSync(calls)).toBe(false);
	});
});
