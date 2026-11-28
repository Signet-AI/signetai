import { describe, expect, test } from "bun:test";
import { nativeHookBoundary, nativeSessionEndEvent } from "../hook-lifecycle.js";

describe("native hook lifecycle contracts", () => {
	test("turn stops never finalize sessions", () => {
		for (const harness of ["claude-code", "codex", "muse-code"]) {
			expect(nativeHookBoundary(harness, "Stop")).toBe("turn");
		}
		expect(nativeHookBoundary("opencode", "session.idle")).toBe("turn");
		expect(nativeHookBoundary("openclaw", "agent_end")).toBe("turn");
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
			for (const event of ["session_shutdown", "session_switch", "session_fork", "session_branch"]) {
				expect(nativeHookBoundary(harness, event)).toBe("final");
			}
		}
	});
	test("CLI dispatch uses declared installer events, not harness-name heuristics", () => {
		expect(nativeSessionEndEvent("codex")).toBe("Stop");
		expect(nativeSessionEndEvent("muse-code")).toBe("Stop");
		expect(nativeSessionEndEvent("claude-code")).toBe("SessionEnd");
		expect(nativeSessionEndEvent("kimi")).toBe("SessionEnd");
		expect(nativeSessionEndEvent("hermes-agent")).toBe("on_session_end");
		for (const harness of ["forge", "gemini", "unreal", "unknown"]) {
			expect(nativeSessionEndEvent(harness)).toBeUndefined();
			expect(nativeHookBoundary(harness, "Stop")).toBeUndefined();
			expect(nativeHookBoundary(harness, "session_shutdown")).toBeUndefined();
		}
		expect(nativeHookBoundary("claude-code", "invented-final-event")).toBeUndefined();
		expect(nativeHookBoundary("codex", "session_shutdown")).toBe("final");
	});
});
