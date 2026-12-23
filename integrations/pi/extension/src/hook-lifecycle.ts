export const hookLifecycle = {
	sessionEndEvent: null,
	events: {
		agent_end: "turn",
		session_shutdown: "final",
		session_switch: "final",
		session_fork: "final",
		clear: "final",
		"stale-session-sweep": "final",
	},
	sessionExit: "session_shutdown",
	turnContext: ["dynamicContext", "clockContext"],
	assistantTurns: "turn-end",
	preCompaction: "session_before_compact",
	compactionSummary: "session_compact",
} as const;
