export const hookLifecycle = {
	sessionEndEvent: "Stop",
	events: {
		Stop: "turn",
		clear: "final",
		session_shutdown: "final",
		"stale-session-sweep": "final",
	},
	sessionExit: null,
} as const;
