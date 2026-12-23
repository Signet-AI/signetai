import { captureRemoteSessionEnd } from "./capture.js";

export function hasTranscriptPath(body: unknown): boolean {
	return (
		typeof body === "object" &&
		body !== null &&
		["transcriptPath", "transcript_path"].some(
			(key) => typeof Reflect.get(body, key) === "string" && Reflect.get(body, key).length > 0,
		)
	);
}

export function hasTranscript(body: unknown): boolean {
	return typeof body === "object" && body !== null && ("transcript" in body || "transcriptUpload" in body);
}

export async function captureHookTranscript(
	path: string,
	body: unknown,
	signal?: AbortSignal,
	remote?: Parameters<typeof captureRemoteSessionEnd>[2],
): Promise<unknown> {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return body;
	if (path === "/api/hooks/user-prompt-submit")
		return Object.fromEntries(
			Object.entries(body).filter(
				([key]) =>
					!["transcript", "transcriptPath", "transcript_path", "transcriptUpload", "transcriptOmitted"].includes(key),
			),
		);
	const paths = [Reflect.get(body, "transcriptPath"), Reflect.get(body, "transcript_path")].filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
	if (new Set(paths).size > 1) throw new TypeError("Conflicting transcript paths");
	const payload = Object.fromEntries(Object.entries(body).filter(([key]) => key !== "transcript_path"));
	const upload: Parameters<typeof captureRemoteSessionEnd>[2] =
		path === "/api/hooks/session-end"
			? remote
			: remote && ["/api/hooks/pre-compaction", "/api/hooks/session-checkpoint-extract"].includes(path)
				? { ...remote, snapshotDirectory: undefined, boundary: "turn" }
				: undefined;
	const captured = await captureRemoteSessionEnd(
		paths.length ? { ...payload, transcriptPath: paths[0] } : payload,
		signal,
		upload,
		path !== "/api/hooks/session-end",
	);
	if (
		path === "/api/hooks/pre-compaction" &&
		typeof captured === "object" &&
		captured !== null &&
		"transcript" in captured &&
		typeof captured.transcript === "string"
	) {
		const context = Reflect.get(captured, "sessionContext");
		return {
			...captured,
			sessionContext:
				typeof context === "string" && context.length > 0
					? `${context}\n\n${captured.transcript}`
					: captured.transcript,
		};
	}
	return captured;
}
