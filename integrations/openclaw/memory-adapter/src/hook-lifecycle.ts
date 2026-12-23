export const hookLifecycle = {
	sessionEndEvent: null,
	events: {
		agent_end: "turn",
		session_end: "final",
		clear: "final",
		session_shutdown: "final",
		"stale-session-sweep": "final",
	},
	sessionExit: "session_end",
	turnContext: ["dynamicContext", "clockContext"],
	assistantTurns: "turn-end",
	preCompaction: "before_compaction",
	compactionSummary: "after_compaction",
} as const;
