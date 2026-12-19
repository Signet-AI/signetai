import { maintenanceCall, type CoreHandle, type MaintenancePrincipal, type PortableBundle } from "../index.ts";

export function restoreBundle(
	handle: CoreHandle,
	request: {
		readonly requestId: string;
		readonly now: string;
		readonly principal: MaintenancePrincipal;
		readonly bundle: PortableBundle;
		readonly targetAgentId?: string;
	},
) {
	const opened = maintenanceCall(handle, "offline.importOpen", {
		now: request.now,
		principal: request.principal,
		targetAgentId: request.targetAgentId,
	});
	let committed = false;
	try {
		let ordinal = 0;
		for (const kind of ["memories", "entities", "relations"] as const) {
			for (let start = 0; start < request.bundle[kind].length; start += 1000) {
				maintenanceCall(handle, "offline.importChunk", {
					...request,
					importId: opened.importId,
					requestId: `${request.requestId}:chunk:${ordinal++}`,
					bundle: {
						memories: [],
						entities: [],
						relations: [],
						[kind]: request.bundle[kind].slice(start, start + 1000),
					},
				});
			}
		}
		const receipt = maintenanceCall(handle, "offline.importCommit", {
			requestId: request.requestId,
			now: request.now,
			principal: request.principal,
			importId: opened.importId,
		});
		committed = true;
		return receipt;
	} finally {
		if (!committed)
			maintenanceCall(handle, "offline.importAbort", { principal: request.principal, importId: opened.importId });
	}
}
