import { DASHBOARD_HANDOFF_PARAM } from "../../../../libs/sdk/src/dashboard-handoff";
import type { NodeTransport } from "../../../../libs/sdk/src/node.js";

export async function dashboardHandoffUrl(transport: NodeTransport, url: string, view?: string): Promise<string> {
	const handoff = await transport.post<{ code: string; expiresAt: string }>("/api/auth/handoff", {});
	if (!/^[A-Za-z0-9_-]{1,256}$/.test(handoff.code) || Date.parse(handoff.expiresAt) <= Date.now())
		throw new Error("Invalid dashboard handoff");
	const destination = new URL(url);
	destination.hash = `${DASHBOARD_HANDOFF_PARAM}=${handoff.code}${view ? `&view=${view}` : ""}`;
	destination.search = "";
	return destination.href;
}
