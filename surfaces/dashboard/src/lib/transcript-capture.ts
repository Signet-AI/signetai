export interface TranscriptCaptureCounts {
	readonly quarantined?: number;
	readonly stuckSessions?: number;
}

export function stuckCaptureTitle(count: number): string {
	return `${count} session${count === 1 ? " has" : "s have"} turns that weren't captured`;
}

export const STUCK_CAPTURE_DETAIL =
	"Each has 32 or more live turns that were not captured. New turns are still recorded after them; run signet status on the server to inspect or requeue the stuck captures.";

export function stuckSessionCount(capture: TranscriptCaptureCounts | null | undefined): number {
	const count = capture?.stuckSessions;
	return typeof count === "number" && Number.isFinite(count) && count > 0 ? count : 0;
}
