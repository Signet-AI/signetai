import assert from "node:assert/strict";
import { record, text } from "./http";

const input = record(await Bun.stdin.json());
const harness = text(input.harness);
const origin = text(input.origin);
const path = text(input.path);
const body = record(input.body);
assert(origin.startsWith("http://127.0.0.1:"));
let result: unknown;
if (harness === "openclaw" && path === "/api/hooks/session-end") {
	const { onSessionEnd } = await import("../../../integrations/openclaw/memory-adapter/src/index");
	result = await onSessionEnd(harness, {
		daemonUrl: origin,
		agentId: text(body.agentId),
		sessionKey: text(body.sessionKey),
		transcriptPath: text(body.transcriptPath),
		...(body.reason === undefined ? {} : { reason: text(body.reason) }),
		nativeHookEvent: input.event === undefined ? undefined : text(input.event),
	});
} else if (harness === "opencode") {
	const { createDaemonClient } = await import("../../../integrations/opencode/plugin/src/daemon-client");
	result = await createDaemonClient(origin).post(path, body, 60_000);
} else if (harness === "pi" || harness === "oh-my-pi") {
	const { createDaemonClient } =
		harness === "pi"
			? await import("../../../integrations/pi/extension/src/daemon-client")
			: await import("../../../integrations/oh-my-pi/extension/src/daemon-client");
	result = await createDaemonClient(origin).post(path, body, 60_000);
} else {
	const { NodeTransport, resolveTarget } = await import("../../../libs/sdk/src/node");
	result = await new NodeTransport(await resolveTarget({ harness, configUrl: origin }), { timeoutMs: 60_000 }).request(
		"POST",
		path,
		{ body },
	);
}
assert(result !== null && result !== undefined, "Native client delivery failed");
console.log(JSON.stringify(result));
