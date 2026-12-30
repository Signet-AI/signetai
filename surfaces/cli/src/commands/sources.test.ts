import "../../../../tests/support/connector-safety.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addWebSource, loadSourcesConfig } from "@signet/core";
import { Command } from "commander";
import { registerSourcesCommands } from "./sources";

describe("sources CLI commands", () => {
	let dir = "";
	let originalLog: typeof console.log;
	let originalError: typeof console.error;
	let originalWarn: typeof console.warn;
	let previousExitCode: string | number | undefined;

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "signet-cli-sources-command-"));
		previousExitCode = process.exitCode;
		Reflect.deleteProperty(process, "exitCode");
		originalLog = console.log;
		originalError = console.error;
		originalWarn = console.warn;
		console.log = () => {};
		console.error = () => {};
		console.warn = () => {};
	});

	afterEach(() => {
		console.log = originalLog;
		console.error = originalError;
		console.warn = originalWarn;
		if (previousExitCode === undefined) process.exitCode = 0;
		else process.exitCode = previousExitCode;
		rmSync(dir, { recursive: true, force: true });
	});

	it("lists what the daemon added, without a source that is being removed (#2699)", async () => {
		const add = (path: string) => {
			const added = addWebSource(
				{
					url: `https://example.com/${path}`,
					name: path,
					writeIdentity: { agentId: "default", authorUserId: null, authorCredential: "local" },
				},
				dir,
			);
			if (!added.ok) throw new Error(added.error);
			return added.source;
		};
		add("kept");
		mkdirSync(join(dir, ".daemon"), { recursive: true });
		writeFileSync(
			join(dir, ".daemon", "source-deletion-tombstones.json"),
			JSON.stringify([{ id: "one", source: add("leaving"), agentId: "default", deletedAt: new Date().toISOString() }]),
		);
		const lines: string[] = [];
		console.log = (...args: unknown[]) => lines.push(args.join(" "));
		const program = new Command();
		registerSourcesCommands(program, {
			agentsDir: dir,
			secretApiCall: async () => ({ ok: true, data: { authors: [], agents: [], memories: [] } }),
		});

		await program.parseAsync(["node", "test", "sources", "list"]);

		expect(lines.join("\n")).toContain("kept (web");
		expect(lines.join("\n")).not.toContain("leaving");
	});

	it("resumes uploads after verifying the retained prefix and sends bounded chunks", async () => {
		const bytes = Buffer.alloc(2 * 1024 ** 2 + 3, 97),
			file = join(dir, "resume.jsonl");
		writeFileSync(file, bytes);
		const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
		let digest = "";
		for (let offset = 0; offset < 1024 ** 2; offset += 64 * 1024) {
			const part = bytes.subarray(offset, offset + 64 * 1024);
			digest = hash(`${digest}:${hash(part)}:${part.length}`);
		}
		const calls: Array<{ path: string; opts?: RequestInit }> = [];
		const deps = {
			agentsDir: dir,
			fetchDaemonResult: async <T>() => ({
				ok: true as const,
				data: {
					files: [
						{
							id: "file",
							state: "staging",
							upload_offset: 1024 ** 2,
							upload_generation: 2,
							upload_size: bytes.length,
							upload_digest: digest,
						},
					],
				} as T,
			}),
			fetchDaemonRaw: async (path: string, opts?: RequestInit) => {
				calls.push({ path, opts });
				return { ok: true as const, response: Response.json({ offset: bytes.length }) };
			},
		};
		const program = new Command();
		registerSourcesCommands(program, deps);
		await program.parseAsync(["node", "test", "sources", "imports", "upload", "job", "file", file, "--agent", "a"]);
		expect(calls.map((call) => call.opts?.method)).toEqual(["PATCH", "PATCH", "POST"]);
		expect(new Headers(calls[0]?.opts?.headers).get("upload-offset")).toBe(String(1024 ** 2));
		expect(new Headers(calls[0]?.opts?.headers).get("upload-generation")).toBe("2");
		expect((calls[0]?.opts?.body as Uint8Array | undefined)?.length).toBe(1024 ** 2);
		expect((calls[1]?.opts?.body as Uint8Array | undefined)?.length).toBe(3);
		writeFileSync(file, Buffer.alloc(bytes.length, 98));
		calls.length = 0;
		const retry = new Command();
		registerSourcesCommands(retry, deps);
		await retry.parseAsync(["node", "test", "sources", "imports", "upload", "job", "file", file, "--agent", "a"]);
		expect(calls).toHaveLength(0);
	});
	for (const scenario of ["deadline", "lost-ack", "exhausted", "denied", "generation", "different-bytes"] as const) {
		it(`reconciles bounded upload retries: ${scenario}`, async () => {
			const bytes = Buffer.alloc(64 * 1024, 97),
				file = join(dir, "retry.jsonl");
			writeFileSync(file, bytes);
			const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
			let requests = 0,
				reads = 0,
				finalized = false;
			const program = new Command();
			registerSourcesCommands(program, {
				agentsDir: dir,
				fetchDaemonResult: async <T>() => {
					reads++;
					return {
						ok: true as const,
						data: {
							files: [
								{
									id: "file",
									state: "staging",
									upload_generation: scenario === "generation" && reads > 1 ? 1 : 0,
									upload_size: bytes.length,
									upload_offset: scenario === "lost-ack" && reads > 1 ? bytes.length : 0,
									upload_digest:
										scenario === "different-bytes" && reads > 1
											? "different"
											: scenario === "lost-ack" && reads > 1
												? hash(`:${hash(bytes)}:${bytes.length}`)
												: "",
								},
							],
						} as T,
					};
				},
				fetchDaemonRaw: async (_path, opts) => {
					if (opts?.method === "POST") {
						finalized = true;
						return { ok: true, response: Response.json({}) };
					}
					requests++;
					expect(new Headers(opts?.headers).get("upload-offset")).toBe("0");
					expect(opts?.body).toEqual(bytes);
					return requests === 1 || scenario === "exhausted"
						? { ok: false, reason: "http", status: scenario === "denied" ? 403 : 503, error: "DB_OWNER_DEADLINE" }
						: { ok: true, response: Response.json({ offset: bytes.length }) };
				},
			});
			await program.parseAsync(["node", "test", "sources", "imports", "upload", "job", "file", file, "--agent", "a"]);
			expect(finalized).toBe(scenario === "deadline" || scenario === "lost-ack");
			expect(requests).toBe(scenario === "exhausted" ? 4 : finalized ? 2 : 1);
			expect(reads).toBe(scenario === "exhausted" ? 4 : scenario === "denied" ? 1 : 2);
		});
	}
	it("retries finalization after a transient owner failure", async () => {
		const bytes = Buffer.alloc(64 * 1024, 97),
			file = join(dir, "finalize-retry.jsonl");
		writeFileSync(file, bytes);
		let reads = 0,
			finalizations = 0;
		const program = new Command();
		registerSourcesCommands(program, {
			agentsDir: dir,
			fetchDaemonResult: async <T>() => {
				reads++;
				return {
					ok: true as const,
					data: {
						files: [
							{
								id: "file",
								state: "staging",
								upload_size: bytes.length,
								upload_generation: 0,
								upload_offset: reads > 1 ? bytes.length : 0,
								upload_digest: "",
							},
						],
					} as T,
				};
			},
			fetchDaemonRaw: async (_path, opts) => {
				if (opts?.method === "PATCH") return { ok: true, response: Response.json({ offset: bytes.length }) };
				finalizations++;
				return finalizations === 1
					? { ok: false, reason: "timeout" as const }
					: { ok: true, response: Response.json({ state: "ready" }) };
			},
		});
		await program.parseAsync(["node", "test", "sources", "imports", "upload", "job", "file", file, "--agent", "a"]);
		expect(reads).toBe(2);
		expect(finalizations).toBe(2);
	});
	it("retries transient reconciliation status reads", async () => {
		const bytes = Buffer.alloc(64 * 1024, 97),
			file = join(dir, "status-retry.jsonl");
		writeFileSync(file, bytes);
		let reads = 0,
			patches = 0;
		const program = new Command();
		registerSourcesCommands(program, {
			agentsDir: dir,
			fetchDaemonResult: async <T>() => {
				reads++;
				if (reads === 2) return { ok: false as const, reason: "http" as const, status: 503, error: "busy" };
				return {
					ok: true as const,
					data: {
						files: [
							{
								id: "file",
								state: "staging",
								upload_size: bytes.length,
								upload_generation: 0,
								upload_offset: 0,
								upload_digest: "",
							},
						],
					} as T,
				};
			},
			fetchDaemonRaw: async (_path, opts) => {
				if (opts?.method === "POST") return { ok: true, response: Response.json({ state: "ready" }) };
				patches++;
				return patches === 1
					? { ok: false, reason: "http" as const, status: 503, error: "busy" }
					: { ok: true, response: Response.json({ offset: bytes.length }) };
			},
		});
		await program.parseAsync(["node", "test", "sources", "imports", "upload", "job", "file", file, "--agent", "a"]);
		expect(reads).toBe(3);
		expect(patches).toBe(2);
	});
	it("wires desktop-cache mode through the Discord add command", async () => {
		const cachePath = join(dir, "discord");
		const program = new Command();
		program.exitOverride();
		registerSourcesCommands(program, { agentsDir: dir });

		await program.parseAsync([
			"node",
			"test",
			"sources",
			"add",
			"discord",
			"--mode",
			"desktop-cache",
			"--desktop-cache-path",
			cachePath,
			"--full-cache",
			"--name",
			"CLI Discord Cache",
		]);

		const [source] = loadSourcesConfig(dir).sources;
		expect(source?.id.startsWith("discord-cache:")).toBe(true);
		expect(source?.root).toBe(cachePath);
		expect(source?.providerSettings?.syncMode).toBe("desktop-cache");
		expect(source?.providerSettings?.desktopCacheFullScan).toBe(true);
		expect(process.exitCode).not.toBe(1);
	});

	it("wires GitHub source adds through the daemon so the initial index job is queued", async () => {
		const calls: Array<{ method: string; path: string; body: unknown; timeoutMs?: number }> = [];
		const program = new Command();
		program.exitOverride();
		registerSourcesCommands(program, {
			agentsDir: dir,
			secretApiCall: async (method, path, body, timeoutMs) => {
				calls.push({ method, path, body, timeoutMs });
				return {
					ok: true,
					data: {
						created: true,
						queued: true,
						source: {
							id: "github:signet-ai-signetai",
							kind: "github",
							name: "GitHub CLI",
							root: "github://repos/Signet-AI/signetai",
							enabled: true,
							mode: "read-only",
							createdAt: "2026-05-24T00:00:00.000Z",
							updatedAt: "2026-05-24T00:00:00.000Z",
							providerSettings: {
								repos: ["Signet-AI/signetai"],
								tokenRef: "gh_token",
								resourceTypes: ["issues"],
							},
						},
						job: { id: "source-index:github:signet-ai-signetai:1" },
					},
				};
			},
		});

		await program.parseAsync([
			"node",
			"test",
			"sources",
			"add",
			"github",
			"--repo",
			"Signet-AI/signetai",
			"--token-ref",
			"gh_token",
			"--resource-type",
			"issues",
			"--max-items",
			"50",
			"--name",
			"GitHub CLI",
		]);

		expect(calls).toEqual([
			{
				method: "POST",
				path: "/api/sources/github",
				timeoutMs: 30_000,
				body: {
					repos: ["Signet-AI/signetai"],
					tokenRef: "gh_token",
					name: "GitHub CLI",
					resourceTypes: ["issues"],
					state: "all",
					includeComments: true,
					labels: [],
					maxItemsPerRepo: 50,
				},
			},
		]);
		expect(loadSourcesConfig(dir).sources).toHaveLength(0);
		expect(process.exitCode).not.toBe(1);
	});

	it("wires Notion source adds through the daemon so the initial index job is queued", async () => {
		const calls: Array<{ method: string; path: string; body: unknown; timeoutMs?: number }> = [];
		const program = new Command();
		program.exitOverride();
		registerSourcesCommands(program, {
			agentsDir: dir,
			secretApiCall: async (method, path, body, timeoutMs) => {
				calls.push({ method, path, body, timeoutMs });
				return {
					ok: true,
					data: {
						created: true,
						queued: true,
						source: {
							id: "notion:abc",
							kind: "notion",
							name: "Notion CLI",
							root: "notion://integrations/NOTION_TOKEN",
							enabled: true,
							mode: "read-only",
							createdAt: "2026-10-04T00:00:00.000Z",
							updatedAt: "2026-10-04T00:00:00.000Z",
							providerSettings: { tokenRef: "NOTION_TOKEN", maxPages: 75 },
						},
						job: { id: "source-index:notion:abc:1" },
					},
				};
			},
		});

		await program.parseAsync([
			"node",
			"test",
			"sources",
			"add",
			"notion",
			"--token-ref",
			"NOTION_TOKEN",
			"--max-pages",
			"75",
			"--name",
			"Notion CLI",
		]);

		expect(calls).toEqual([
			{
				method: "POST",
				path: "/api/sources/notion",
				timeoutMs: 30_000,
				body: { tokenRef: "NOTION_TOKEN", name: "Notion CLI", maxPages: 75 },
			},
		]);
		expect(loadSourcesConfig(dir).sources).toHaveLength(0);
		expect(process.exitCode).not.toBe(1);
	});

	it("falls back to local GitHub source config when the daemon is unreachable", async () => {
		const calls: Array<{ method: string; path: string }> = [];
		const program = new Command();
		program.exitOverride();
		registerSourcesCommands(program, {
			agentsDir: dir,
			secretApiCall: async (method, path) => {
				calls.push({ method, path });
				return { ok: false, data: { error: "Could not reach Signet daemon" } };
			},
		});

		await program.parseAsync([
			"node",
			"test",
			"sources",
			"add",
			"github",
			"--repo",
			"Signet-AI/signetai",
			"--resource-type",
			"issues",
			"--name",
			"GitHub CLI",
		]);

		const [source] = loadSourcesConfig(dir).sources;
		expect(calls).toEqual([{ method: "POST", path: "/api/sources/github" }]);
		expect(source?.kind).toBe("github");
		expect(source?.providerSettings?.repos).toEqual(["Signet-AI/signetai"]);
		expect(process.exitCode).not.toBe(1);
	});

	it("wires Discord source adds through the daemon so the initial index job is queued", async () => {
		const calls: Array<{ method: string; path: string; body: unknown; timeoutMs?: number }> = [];
		const program = new Command();
		program.exitOverride();
		registerSourcesCommands(program, {
			agentsDir: dir,
			secretApiCall: async (method, path, body, timeoutMs) => {
				calls.push({ method, path, body, timeoutMs });
				return {
					ok: true,
					data: {
						created: true,
						queued: true,
						source: {
							id: "discord:source",
							kind: "discord",
							name: "Discord CLI",
							root: "discord://guilds/123456789012345678",
							enabled: true,
							mode: "read-only",
							createdAt: "2026-05-24T00:00:00.000Z",
							updatedAt: "2026-05-24T00:00:00.000Z",
							providerSettings: { guildIds: ["123456789012345678"], tokenRef: "discord_token" },
						},
						job: { id: "source-index:discord:source:1" },
					},
				};
			},
		});

		await program.parseAsync([
			"node",
			"test",
			"sources",
			"add",
			"discord",
			"--guild",
			"123456789012345678",
			"--token-ref",
			"discord_token",
			"--name",
			"Discord CLI",
			"--attachment-text",
			"--max-attachment-text-bytes",
			"2048",
		]);

		expect(calls).toEqual([
			{
				method: "POST",
				path: "/api/sources/discord",
				timeoutMs: 30_000,
				body: {
					guildIds: ["123456789012345678"],
					tokenRef: "discord_token",
					name: "Discord CLI",
					desktopCachePath: undefined,
					desktopCacheFullScan: undefined,
					channelFilter: [],
					maxMessagesPerChannel: undefined,
					includeThreads: true,
					includeArchivedThreads: true,
					includePrivateArchivedThreads: undefined,
					includeMembers: true,
					includeAttachments: true,
					includeAttachmentText: true,
					maxAttachmentTextBytes: 2048,
					includeEmbeds: true,
					includePolls: true,
					includeThreadMembers: true,
					since: undefined,
					syncMode: "rest",
				},
			},
		]);
		expect(loadSourcesConfig(dir).sources).toHaveLength(0);
		expect(process.exitCode).not.toBe(1);
	});

	it("wires source snapshot export through the daemon command path", async () => {
		const out = join(dir, "snapshot.json");
		const calls: Array<{ method: string; path: string }> = [];
		const program = new Command();
		program.exitOverride();
		registerSourcesCommands(program, {
			agentsDir: dir,
			secretApiCall: async (method, path) => {
				calls.push({ method, path });
				return {
					ok: true,
					data: { version: 1, source: { id: "discord:source" }, artifacts: [], skipped: { localDiscordArtifacts: 0 } },
				};
			},
		});

		await program.parseAsync([
			"node",
			"test",
			"sources",
			"snapshot",
			"export",
			"discord:source",
			"--include-local-discord",
			"--out",
			out,
		]);

		expect(calls).toEqual([{ method: "GET", path: "/api/sources/discord%3Asource/snapshot?includeLocalDiscord=true" }]);
		expect(existsSync(out)).toBe(true);
		expect(process.exitCode).not.toBe(1);
	});

	it.each([
		["without a token", [], ["issues", "pulls", "docs"]],
		["with a token", ["--token-ref", "GITHUB_TOKEN"], ["issues", "pulls", "discussions", "docs"]],
	])("adds a GitHub source with the default types and doc paths %s", async (_name, flags, resourceTypes) => {
		const program = new Command();
		registerSourcesCommands(program, { agentsDir: dir });

		await program.parseAsync(["node", "test", "sources", "add", "github", "--repo", "Signet-AI/signetai", ...flags]);

		const settings = loadSourcesConfig(dir).sources[0]?.providerSettings;
		expect(settings).toMatchObject({ resourceTypes });
		expect(settings).not.toMatchObject({ docPaths: [] });
	});

	it("leaves unpassed GitHub lists out of the daemon request", async () => {
		const bodies: unknown[] = [];
		const program = new Command();
		registerSourcesCommands(program, {
			agentsDir: dir,
			secretApiCall: async (_method, _path, body) => {
				bodies.push(JSON.parse(JSON.stringify(body)));
				return { ok: false, data: { error: "refused" } };
			},
		});

		await program.parseAsync(["node", "test", "sources", "add", "github", "--repo", "Signet-AI/signetai"]);

		expect(bodies[0]).not.toHaveProperty("resourceTypes");
		expect(bodies[0]).not.toHaveProperty("docPaths");
	});
});

it("local source JSON uses the daemon public view instead of serializing private source configuration", async () => {
	const dir = mkdtempSync(join(tmpdir(), "source-public-json-")),
		output: string[] = [],
		original = console.log;
	console.log = (value: unknown) => output.push(String(value));
	try {
		const program = new Command();
		registerSourcesCommands(program, {
			agentsDir: dir,
			secretApiCall: async () => ({
				ok: true,
				data: { sources: [{ id: "canonical-source", authorUserId: "author-id", agentId: "agent-id" }] },
			}),
		});
		await program.parseAsync(["sources", "list", "--json"], { from: "user" });
		expect(JSON.parse(output.join(""))).toEqual({
			sources: [{ id: "canonical-source", authorUserId: "author-id", agentId: "agent-id" }],
		});
	} finally {
		console.log = original;
		rmSync(dir, { recursive: true, force: true });
	}
});
