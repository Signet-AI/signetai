export const hookLifecycle = {
	sessionEndEvent: null,
	events: {
		"session.idle": "turn",
		"session.deleted": "final",
		clear: "final",
		session_shutdown: "final",
		"stale-session-sweep": "final",
	},
	sessionExit: "session.deleted",
	turnContext: ["dynamicContext", "clockContext"],
	assistantTurns: "turn-end",
	preCompaction: "experimental.session.compacting",
	compactionSummary: "session.compacted",
} as const;
