export const hookLifecycle = {
	sessionEndEvent: "SessionEnd",
	events: {
		Stop: "turn",
		SessionEnd: "final",
		clear: "final",
		resume: "final",
		logout: "final",
		prompt_input_exit: "final",
		other: "final",
		bypass_permissions_disabled: "final",
		session_shutdown: "final",
		"stale-session-sweep": "final",
	},
	sessionExit: "SessionEnd",
} as const;
