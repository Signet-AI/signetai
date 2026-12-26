import "../../../../tests/support/connector-safety.js";
import { expect, spyOn, test } from "bun:test";
import { Command } from "commander";
import type { DaemonFetchResult } from "../lib/daemon.js";
import { registerSkillCommands } from "./skill.js";

async function run(
	args: readonly string[],
	reply: unknown,
	installed: DaemonFetchResult<never> = { ok: false, reason: "offline" },
): Promise<{ output: string; requests: { path: string; body?: BodyInit | null; timeout?: number }[] }> {
	const requests: { path: string; body?: BodyInit | null; timeout?: number }[] = [];
	const lines: string[] = [];
	const log = spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
		lines.push(parts.join(" "));
	});
	const outside = spyOn(globalThis, "fetch").mockRejectedValue(new Error("no direct network access"));
	try {
		const program = new Command();
		registerSkillCommands(program, {
			AGENTS_DIR: "/nonexistent",
			SKILLS_DIR: "/nonexistent",
			fetchFromDaemon: async <T>(path: string, opts?: RequestInit) => {
				requests.push({ path, body: opts?.body });
				return reply as T;
			},
			fetchDaemonResult: async (path, opts) => {
				requests.push({ path, body: opts?.body, timeout: opts?.timeout });
				return installed;
			},
			isDaemonRunning: async () => true,
		});
		await program.parseAsync(["skill", ...args], { from: "user" });
		expect(outside).not.toHaveBeenCalled();
		return { output: Bun.stripANSI(lines.join("\n")), requests };
	} finally {
		log.mockRestore();
		outside.mockRestore();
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
	const { output } = await run(["search", "browser"], null);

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
	const { output, requests } = await run(["install", "clawhub@browser-use"], null, result);
	const errors = Bun.stripANSI(stderr.mock.calls.flat().join("\n"));
	stderr.mockRestore();
	progress.mockRestore();

	expect(errors).toContain(shown);
	expect(output).not.toContain("provide full GitHub path");
	expect(requests[0]?.timeout).toBeGreaterThan(60_000);
});

test("skill install accepts an id printed by skill search", async () => {
	const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
	const { requests } = await run(["install", "clawhub@browser-use"], null, {
		ok: true,
		data: undefined as never,
	});
	const shown = Bun.stripANSI(stderr.mock.calls.map(([chunk]) => String(chunk)).join(""));
	stderr.mockRestore();

	expect(shown).toContain("Installed clawhub@browser-use to /nonexistent\n");
	expect(requests[0]?.body).toBe(JSON.stringify({ name: "browser-use", source: "clawhub@browser-use" }));
});
