export interface TranscriptCaptureCounts {
	readonly quarantined?: number;
	readonly stuckSessions?: number;
	readonly waiting?: number;
	readonly dropped?: number;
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

export function waitingCaptureTitle(count: number): string {
	return `${count} capture${count === 1 ? " has" : "s have"} waited more than two minutes`;
}

export const WAITING_CAPTURE_DETAIL =
	"These turns are recorded and queued; they are written to your transcripts in order once capture catches up. If the number keeps growing, check the daemon logs.";

export function waitingCaptureCount(capture: TranscriptCaptureCounts | null | undefined): number {
	const count = capture?.waiting;
	return typeof count === "number" && Number.isFinite(count) && count > 0 ? count : 0;
}

export function droppedCaptureTitle(count: number): string {
	return `${count} turn${count === 1 ? " was" : "s were"} not captured`;
}

export const DROPPED_CAPTURE_DETAIL =
	"Each one is marked by a gap in its transcript: either the capture backlog was full, or the turn's session belonged to another person. Turns before and after it were kept. Check the daemon logs for details.";

export function droppedCaptureCount(capture: TranscriptCaptureCounts | null | undefined): number {
	const count = capture?.dropped;
	return typeof count === "number" && Number.isFinite(count) && count > 0 ? count : 0;
}

export function sumCaptureCounts(
	counts: readonly (TranscriptCaptureCounts | null | undefined)[],
): TranscriptCaptureCounts {
	return {
		quarantined: counts.reduce((total, capture) => total + (capture?.quarantined ?? 0), 0),
		stuckSessions: counts.reduce((total, capture) => total + stuckSessionCount(capture), 0),
		waiting: counts.reduce((total, capture) => total + waitingCaptureCount(capture), 0),
		dropped: counts.reduce((total, capture) => total + droppedCaptureCount(capture), 0),
	};
}
