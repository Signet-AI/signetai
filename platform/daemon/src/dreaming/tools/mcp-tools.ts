import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { daemonFetch, errorResult, textResult } from "../../http/mcp/tools.js";

export interface DreamingMcpServerOptions {
	readonly daemonUrl: string;
	readonly agentId: string;
	readonly passId?: string;
	readonly version: string;
}
const manifestSchema = z.object({
	items: z.array(
		z.object({
			id: z.string().min(1),
			title: z.string(),
			description: z.string(),
			readOnly: z.boolean(),
			inputSchema: z.record(z.string(), z.unknown()),
		}),
	),
});

export async function createDreamingMcpServer(options: DreamingMcpServerOptions): Promise<McpServer> {
	const response = await daemonFetch<unknown>(options.daemonUrl, "/api/dream/tools");
	if (!response.ok) throw new Error(`Dreaming capability manifest failed: ${response.error}`);
	const manifest = manifestSchema.parse(response.data);
	const server = new McpServer({ name: "signet-dreaming", version: options.version });
	for (const capability of manifest.items) {
		server.registerTool(
			capability.id,
			{
				title: capability.title,
				description: capability.description,
				inputSchema: z.fromJSONSchema(capability.inputSchema) as never,
				annotations: { readOnlyHint: capability.readOnly },
			},
			(async (input: unknown) => {
				const result = await daemonFetch<unknown>(
					options.daemonUrl,
					`/api/dream/tools/${encodeURIComponent(capability.id)}`,
					{
						method: "POST",
						body: {
							input,
							agentId: options.agentId,
							actor: "dreaming-acpx",
							...(options.passId ? { passId: options.passId } : {}),
						},
					},
				);
				return result.ok ? textResult(result.data) : errorResult(`Dreaming ${capability.id} failed: ${result.error}`);
			}) as never,
		);
	}
	return server;
}
