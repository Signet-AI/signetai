interface NetworkFields {
	readonly bindHost?: unknown;
	readonly networkMode?: unknown;
}

export interface NetworkReport {
	readonly bindHost: string | null;
	readonly networkMode: string | null;
	readonly network:
		| { readonly disclosed: true }
		| { readonly disclosed: false; readonly reason: string; readonly message: string };
}

export function reportedNetwork(status: unknown): NetworkReport {
	const fields: NetworkFields = typeof status === "object" && status !== null ? status : {};
	const { bindHost, networkMode } = fields;
	if (typeof bindHost === "string" && typeof networkMode === "string")
		return { bindHost, networkMode, network: { disclosed: true } };
	const message = "The daemon does not report network details to this account.";
	return { bindHost: null, networkMode: null, network: { disclosed: false, reason: "not_disclosed", message } };
}

export function describeNetwork(report: NetworkReport): string {
	return report.network.disclosed
		? `Network: ${report.networkMode} (bound to ${report.bindHost})`
		: `Network details unavailable: ${report.network.message}`;
}
