export const hookLifecycle = {
	sessionEndEvent: "SessionEnd",
	events: {
		SessionEnd: "final",
		clear: "final",
		session_shutdown: "final",
		"stale-session-sweep": "final",
	},
	sessionExit: "SessionEnd",
	turnContext: ["dynamicContext", "clockContext"],
	assistantTurns: null,
	preCompaction: null,
	compactionSummary: null,
} as const;
