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
} as const;
