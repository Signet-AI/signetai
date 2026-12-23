export const hookLifecycle = {
	sessionEndEvent: "Stop",
	events: {
		Stop: "turn",
		clear: "final",
		session_shutdown: "final",
		"stale-session-sweep": "final",
	},
	sessionExit: null,
	turnContext: ["dynamicContext", "clockContext"],
	assistantTurns: "turn-end",
	preCompaction: null,
	compactionSummary: null,
} as const;
