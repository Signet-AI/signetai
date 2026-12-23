import { nativeHookBoundary, type HookLifecycleMapping } from "../../../../libs/sdk/src/node.js";
import { hookLifecycle as mapping0 } from "../../../../integrations/claude-code/connector/src/hook-lifecycle.js";
import { hookLifecycle as mapping1 } from "../../../../integrations/codex/connector/src/hook-lifecycle.js";
import { hookLifecycle as mapping2 } from "../../../../integrations/muse-code/connector/src/hook-lifecycle.js";
import { hookLifecycle as mapping3 } from "../../../../integrations/kimi/connector/src/hook-lifecycle.js";
import { hookLifecycle as mapping4 } from "../../../../integrations/hermes-agent/connector/src/hook-lifecycle.js";
import { hookLifecycle as mapping5 } from "../../../../integrations/opencode/plugin/src/hook-lifecycle.js";
import { hookLifecycle as mapping6 } from "../../../../integrations/openclaw/memory-adapter/src/hook-lifecycle.js";
import { hookLifecycle as mapping7 } from "../../../../integrations/pi/extension/src/hook-lifecycle.js";
import { hookLifecycle as mapping8 } from "../../../../integrations/oh-my-pi/extension/src/hook-lifecycle.js";
import { hookLifecycle as mapping9 } from "../../../../integrations/forge/connector/src/hook-lifecycle.js";
import { hookLifecycle as mapping10 } from "../../../../integrations/gemini/connector/src/hook-lifecycle.js";
import { hookLifecycle as mapping11 } from "../../../../integrations/unreal/hook-lifecycle.js";

export const hookLifecycleMappings: Readonly<Record<string, HookLifecycleMapping>> = {
	"claude-code": mapping0,
	codex: mapping1,
	"muse-code": mapping2,
	kimi: mapping3,
	"hermes-agent": mapping4,
	opencode: mapping5,
	openclaw: mapping6,
	pi: mapping7,
	"oh-my-pi": mapping8,
	forge: mapping9,
	gemini: mapping10,
	unreal: mapping11,
};

export function nativeSessionEndEvent(harness: string, reason: string): string | undefined {
	const mapping = Object.hasOwn(hookLifecycleMappings, harness) ? hookLifecycleMappings[harness] : undefined;
	return nativeHookBoundary(mapping, reason) ? reason : (mapping?.sessionEndEvent ?? undefined);
}
