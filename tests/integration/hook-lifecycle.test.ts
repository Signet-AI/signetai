import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { HookLifecycleMapping } from "../../libs/sdk/src/hook-lifecycle.js";
import { nativeHookBoundary as applyBoundary } from "../../libs/sdk/src/hook-lifecycle.js";
import { contracts } from "../support/hook-contract/contracts";
import { hookLifecycleMappings, nativeSessionEndEvent } from "../../surfaces/cli/src/lib/hook-lifecycle.js";

function nativeHookBoundary(harness: string, event: string) {
	return applyBoundary(
		Object.hasOwn(hookLifecycleMappings, harness) ? hookLifecycleMappings[harness] : undefined,
		event,
	);
}

describe("native hook lifecycle contracts", () => {
	test("every integration mapping matches the published boundary table", async () => {
		const root = resolve(import.meta.dir, "../..");
		const docs = await readFile(resolve(root, "web/docs/src/content/docs/hooks.md"), "utf8");
		const codes = (text: string) => Array.from(text.matchAll(/`([^`]+)`/g), (match) => match[1] ?? "");
		const reasons = docs.match(/Explicit Signet final reasons are (.+?) for lifecycle-capable connectors/);
		expect(reasons).not.toBeNull();
		const finalReasons = codes(reasons?.[1] ?? "");
		expect(finalReasons.length).toBeGreaterThan(0);
		const documented: Record<string, HookLifecycleMapping> = {};
		const delivery = new Map(
			(docs.split("| Session closes at | Per-turn context |")[1]?.split("\n\n")[0] ?? "").split("\n").map((line) => {
				const [name = "", exit = "", turn = "", replies = "", before = "", summary = ""] = line.split("|").slice(1);
				return [
					codes(name)[0],
					{
						sessionExit: codes(exit)[0] ?? null,
						contract: {
							turnContext: codes(turn),
							live: replies.trim() === "Turn end",
							preCompaction: codes(before)[0] ?? null,
							compactionSummary: codes(summary)[0] ?? null,
						},
					},
				] as const;
			}),
		);
		const table = docs
			.split("| Connector | CLI session-end event | Turn boundary | Final boundary |")[1]
			?.split("\n\n")[0];
		expect(table).toBeDefined();
		for (const line of (table ?? "").split("\n")) {
			if (!line.startsWith("| ")) continue;
			const [name = "", cli = "", turns = "", finals = ""] = line
				.split("|")
				.slice(1)
				.map((cell) => cell.trim());
			const harness = codes(name)[0];
			if (!harness) continue;
			const events: Record<string, string> = {};
			for (const event of codes(turns)) events[event] = "turn";
			for (const event of codes(finals)) events[event] = "final";
			if (Object.keys(events).length > 0) {
				for (const event of finalReasons) events[event] = "final";
			}
			expect(Object.hasOwn(documented, harness)).toBe(false);
			const row = delivery.get(harness);
			if (!row) throw new Error(`${harness} has no documented hook contract`);
			documented[harness] = { sessionEndEvent: codes(cli)[0] ?? null, events, sessionExit: row.sessionExit };
			const contract = contracts[harness];
			expect(row.contract).toEqual({
				turnContext: contract?.turnContext ?? [],
				live: Boolean(contract?.liveReply),
				preCompaction: contract?.preCompaction ?? null,
				compactionSummary: contract?.compactionSummary ?? null,
			});
		}
		const discovered: Record<string, HookLifecycleMapping> = {};
		for await (const file of new Bun.Glob("integrations/**/hook-lifecycle.ts").scan({ cwd: root })) {
			const harness = file.split("/")[1];
			if (!harness) throw new Error(`Missing integration owner: ${file}`);
			expect(Object.hasOwn(discovered, harness)).toBe(false);
			const module = await import(resolve(root, file));
			discovered[harness] = module.hookLifecycle;
		}
		expect(Object.keys(discovered).length).toBeGreaterThan(0);
		expect(discovered).toEqual(documented);
		expect(hookLifecycleMappings).toEqual(discovered);
	});
	test("turn stops never finalize sessions", () => {
		for (const harness of ["claude-code", "codex", "muse-code"]) {
			expect(nativeHookBoundary(harness, "Stop")).toBe("turn");
		}
		expect(nativeHookBoundary("opencode", "session.idle")).toBe("turn");
		expect(nativeHookBoundary("openclaw", "agent_end")).toBe("turn");
		expect(nativeHookBoundary("openclaw", "session_end")).toBe("final");
	});
	test("real final events do not require an invented reason", () => {
		for (const event of [
			"SessionEnd",
			"prompt_input_exit",
			"clear",
			"resume",
			"logout",
			"other",
			"bypass_permissions_disabled",
		]) {
			expect(nativeHookBoundary("claude-code", event)).toBe("final");
		}
		expect(nativeHookBoundary("hermes-agent", "on_session_end")).toBe("final");
		expect(nativeHookBoundary("kimi", "SessionEnd")).toBe("final");
		expect(nativeHookBoundary("opencode", "session.deleted")).toBe("final");
		for (const harness of ["pi", "oh-my-pi"]) {
			for (const event of ["session_shutdown", "session_switch", "session_fork"]) {
				expect(nativeHookBoundary(harness, event)).toBe("final");
			}
		}
		expect(nativeHookBoundary("pi", "session_branch")).toBeUndefined();
		expect(nativeHookBoundary("oh-my-pi", "session_branch")).toBe("final");
	});
	test("CLI dispatch uses declared installer events, not harness-name heuristics", () => {
		expect(nativeSessionEndEvent("codex", "")).toBe("Stop");
		expect(nativeSessionEndEvent("muse-code", "")).toBe("Stop");
		expect(nativeSessionEndEvent("claude-code", "")).toBe("SessionEnd");
		expect(nativeSessionEndEvent("kimi", "")).toBe("SessionEnd");
		expect(nativeSessionEndEvent("kimi", "exit")).toBe("SessionEnd");
		expect(nativeSessionEndEvent("codex", "session_shutdown")).toBe("session_shutdown");
		expect(nativeSessionEndEvent("hermes-agent", "")).toBe("on_session_end");
		for (const harness of ["forge", "gemini", "unreal", "unknown"]) {
			expect(nativeSessionEndEvent(harness, "")).toBeUndefined();
			expect(nativeHookBoundary(harness, "Stop")).toBeUndefined();
			expect(nativeHookBoundary(harness, "session_shutdown")).toBeUndefined();
		}
		expect(nativeHookBoundary("claude-code", "invented-final-event")).toBeUndefined();
		expect(nativeHookBoundary("codex", "session_shutdown")).toBe("final");
	});
});
