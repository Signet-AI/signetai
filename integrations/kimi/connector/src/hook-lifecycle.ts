export const hookLifecycle = {
	sessionEndEvent: "SessionEnd",
	events: {
		SessionEnd: "final",
		clear: "final",
		session_shutdown: "final",
		"stale-session-sweep": "final",
	},
} as const;
