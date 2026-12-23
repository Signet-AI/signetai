export const hookLifecycle = {
	sessionEndEvent: null,
	events: {
		agent_end: "turn",
		session_shutdown: "final",
		session_switch: "final",
		session_fork: "final",
		session_branch: "final",
		clear: "final",
		"stale-session-sweep": "final",
	},
	sessionExit: "session_shutdown",
} as const;
