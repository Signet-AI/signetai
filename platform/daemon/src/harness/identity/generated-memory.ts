import { localAllReadScope } from "@signet/core";
import { requestMemoryHead } from "../../dreaming/head/head";

export async function inspectGeneratedMemory(content: string): Promise<boolean> {
	return (
		await requestMemoryHead<{ generated: boolean }>({
			readScope: localAllReadScope({ kind: "own", agentId: "default" }),
			action: "inspect",
			agentId: "default",
			content,
		})
	).generated;
}
