import "../../../../tests/support/connector-safety.js";
import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import type { DaemonFetchResult } from "../lib/daemon.js";
import { registerSkillCommands } from "./skill.js";

async function run(
	args: readonly string[],
	reply: unknown,
	installed: DaemonFetchResult<never> = { ok: false, reason: "offline" },
	running = true,
	skillsDir = "/nonexistent",
): Promise<{
	output: string;
	exitCode: typeof process.exitCode;
	requests: { path: string; method?: string; body?: BodyInit | null; timeout?: number }[];
}> {
	const requests: { path: string; method?: string; body?: BodyInit | null; timeout?: number }[] = [];
	const lines: string[] = [];
	const log = spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
		lines.push(parts.join(" "));
	});
	const outside = spyOn(globalThis, "fetch").mockRejectedValue(new Error("no direct network access"));
	process.exitCode = 0;
	try {
		const program = new Command();
		registerSkillCommands(program, {
			AGENTS_DIR: "/nonexistent",
			SKILLS_DIR: skillsDir,
			fetchFromDaemon: async <T>(path: string, opts?: RequestInit) => {
				requests.push({ path, body: opts?.body });
				return reply as T;
			},
			fetchDaemonResult: async (path, opts) => {
				requests.push({ path, method: opts?.method, body: opts?.body, timeout: opts?.timeout });
				return installed;
			},
			isDaemonRunning: async () => running,
		});
		await program.parseAsync(["skill", ...args], { from: "user" });
		expect(outside).not.toHaveBeenCalled();
		return { output: Bun.stripANSI(lines.join("\n")), exitCode: process.exitCode, requests };
	} finally {
		log.mockRestore();
		outside.mockRestore();
		process.exitCode = 0;
	}
}

test("skill search lists the daemon catalog", async () => {
	const { output, requests } = await run(["search", "web browse"], {
		results: [
			{
				name: "browser-use",
				fullName: "acme/skills@browser-use",
				provider: "skills.sh",
				description: "",
				installed: false,
			},
		],
		unavailable: ["ClawHub"],
	});

	expect(requests.map((request) => request.path)).toEqual(["/api/skills/search?q=web%20browse"]);
	expect(output).toContain("acme/skills@browser-use");
	expect(output).toContain("Partial result: ClawHub could not be reached; results may be incomplete or out of date");
});

test("skill search says when the catalog is not reachable", async () => {
	const { output, exitCode } = await run(["search", "browser"], null);

	expect(exitCode).toBe(1);
	expect(output).toContain("catalog is not reachable");
	expect(output).not.toContain("No skills");
});

test("skill search prints results from a daemon that does not report availability", async () => {
	const { output } = await run(["search", "browser"], {
		results: [
			{
				name: "browser-use",
				fullName: "clawhub@browser-use",
				provider: "clawhub",
				description: "",
				installed: false,
			},
		],
	});

	expect(output).toContain("clawhub@browser-use");
	expect(output).not.toContain("Partial result");
});

test.each([["mintlify.com@docs"], ["acme/skills@react:components"]])(
	"skill search does not offer to install %s",
	async (fullName) => {
		const { output } = await run(["search", "docs"], {
			results: [{ name: "docs", fullName, provider: "skills.sh", description: "", installed: false }],
			unavailable: [],
		});

		expect(output).toContain(`${fullName} (not installable with signet skill install)`);
		expect(output).not.toContain("Install with");
	},
);

test.each<[string, DaemonFetchResult<never>, string]>([
	["the daemon's reason", { ok: false, reason: "http", status: 500, error: "already installed" }, "already installed"],
	["an open result after a timeout", { ok: false, reason: "timeout" }, "may still finish"],
])("skill install shows %s", async (_name, result, shown) => {
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	const progress = spyOn(process.stderr, "write").mockReturnValue(true);
	const { output, requests, exitCode } = await run(["install", "clawhub@browser-use"], null, result);
	const spun = Bun.stripANSI(progress.mock.calls.map(([chunk]) => String(chunk)).join(""));
	const errors = Bun.stripANSI(stderr.mock.calls.flat().join("\n"));
	stderr.mockRestore();
	progress.mockRestore();

	expect(errors).toContain(shown);
	expect(spun.includes("Failed to install")).toBe(result.ok === false && result.reason !== "timeout");
	expect(spun.includes("result is unknown")).toBe(result.ok === false && result.reason === "timeout");
	expect(exitCode).toBe(1);
	expect(output).not.toContain("provide full GitHub path");
	expect(requests[0]?.timeout).toBeGreaterThan(60_000);
});

test("skill install accepts an id printed by skill search", async () => {
	const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
	const { requests } = await run(["install", "clawhub@browser-use"], null, {
		ok: true,
		data: { success: true, paths: ["/daemon/skills/browser-use"] } as never,
	});
	const shown = Bun.stripANSI(stderr.mock.calls.map(([chunk]) => String(chunk)).join(""));
	stderr.mockRestore();

	expect(shown).toContain("Installed clawhub@browser-use to /daemon/skills/browser-use\n");
	expect(requests[0]?.body).toBe(JSON.stringify({ name: "browser-use", source: "clawhub@browser-use" }));
});

test.each([true, false])(
	"skill install refuses a bare name before any request (daemon running: %p)",
	async (running) => {
		const stderr = spyOn(console, "error").mockImplementation(() => {});
		const progress = spyOn(process.stderr, "write").mockReturnValue(true);
		const path = process.env.PATH;
		process.env.PATH = "/nonexistent";
		try {
			const { requests, exitCode } = await run(["install", "browser-use"], null, undefined, running);

			expect(requests).toEqual([]);
			expect(exitCode).toBe(1);
			expect(Bun.stripANSI(stderr.mock.calls.flat().join("\n"))).toContain("owner/repo or an id from");
		} finally {
			process.env.PATH = path;
			stderr.mockRestore();
			progress.mockRestore();
		}
	},
);

test.each([["show"], ["uninstall"]])("skill %s refuses a path as a name before touching anything", async (command) => {
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	try {
		const { requests, exitCode } = await run([command, ".."], null);

		expect(requests).toEqual([]);
		expect(exitCode).toBe(1);
		expect(Bun.stripANSI(stderr.mock.calls.flat().join("\n"))).toContain("not a skill name");
	} finally {
		stderr.mockRestore();
	}
});

test("skill install without a daemon runs no installer and says to start one", async () => {
	const bin = mkdtempSync(join(tmpdir(), "signet-skill-runner-"));
	const ran = join(bin, "ran");
	for (const command of ["bun", "bunx", "npm", "npx", "pnpm", "yarn"]) {
		writeFileSync(join(bin, command), `#!/bin/sh\necho "$@" >> "${ran}"\n`);
		chmodSync(join(bin, command), 0o755);
	}
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	const progress = spyOn(process.stderr, "write").mockReturnValue(true);
	const path = process.env.PATH;
	process.env.PATH = bin;
	try {
		const { exitCode, requests } = await run(["install", "owner/repo"], null, undefined, false);

		expect(exitCode).toBe(1);
		expect(requests).toEqual([]);
		expect(existsSync(ran)).toBe(false);
		expect(Bun.stripANSI(stderr.mock.calls.flat().join("\n"))).toContain("signet daemon start");
	} finally {
		process.env.PATH = path;
		rmSync(bin, { recursive: true, force: true });
		stderr.mockRestore();
		progress.mockRestore();
	}
});

async function uninstall(running: boolean, result: DaemonFetchResult<never>, locked = false) {
	const skillsDir = mkdtempSync(join(tmpdir(), "signet-skill-uninstall-"));
	const nested = join(skillsDir, "demo", "nested");
	mkdirSync(nested, { recursive: true });
	writeFileSync(join(nested, "file.txt"), "kept");
	if (locked) chmodSync(nested, 0o000);
	const stderr = spyOn(console, "error").mockImplementation(() => {});
	const progress = spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		const { exitCode, requests } = await run(["uninstall", "demo"], null, result, running, skillsDir);
		const errors = Bun.stripANSI(stderr.mock.calls.flat().join("\n"));
		const spun = Bun.stripANSI(progress.mock.calls.map(([chunk]) => String(chunk)).join(""));
		return { exitCode, requests, output: `${spun}\n${errors}`, kept: existsSync(join(skillsDir, "demo")) };
	} finally {
		stderr.mockRestore();
		progress.mockRestore();
		if (locked) chmodSync(nested, 0o700);
		rmSync(skillsDir, { recursive: true, force: true });
	}
}

test.each<[string, DaemonFetchResult<never>, string]>([
	[
		"the daemon could not remove it",
		{ ok: false, reason: "http", status: 500, error: "Failed to remove skill" },
		"Failed to remove skill",
	],
	["the daemon refused", { ok: false, reason: "http", status: 403, error: "forbidden" }, "forbidden"],
	["the daemon did not answer in time", { ok: false, reason: "timeout" }, "result is unknown"],
])("skill uninstall fails and leaves the files alone when %s", async (_name, result, shown) => {
	const { exitCode, requests, output, kept } = await uninstall(true, result);

	expect(exitCode).toBe(1);
	expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual(["DELETE /api/skills/demo"]);
	expect(output).toContain(shown);
	expect(kept).toBe(true);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"skill uninstall without a daemon fails when the files cannot be removed",
	async () => {
		const { exitCode, output, kept } = await uninstall(false, { ok: false, reason: "offline" }, true);

		expect(exitCode).toBe(1);
		expect(output).toContain("Failed to remove demo");
		expect(kept).toBe(true);
	},
);

test("skill uninstall of an absent skill is not a failure", async () => {
	const { exitCode, output, requests } = await run(["uninstall", "demo"], null);

	expect(exitCode).toBe(0);
	expect(output).toContain("is not installed");
	expect(requests).toEqual([]);
});

test("skill show fails for a skill that is not installed", async () => {
	const { exitCode, output } = await run(["show", "demo"], null);

	expect(exitCode).toBe(1);
	expect(output).toContain("is not installed");
});
