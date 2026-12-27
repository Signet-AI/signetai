import { localAllReadScope } from "@signet/core";

export async function inspectGeneratedMemory(content: string): Promise<boolean> {
	const { requestMemoryHead } = await import("../../dreaming/head/head");
	return (
		await requestMemoryHead<{ generated: boolean }>({
			readScope: localAllReadScope({ kind: "own", agentId: "default" }),
			action: "inspect",
			agentId: "default",
			content,
		})
	).generated;
}
