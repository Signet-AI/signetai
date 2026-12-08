export const hookLifecycle = {
	sessionEndEvent: null,
	events: {
		agent_end: "turn",
		clear: "final",
		session_shutdown: "final",
		"stale-session-sweep": "final",
	},
} as const;
