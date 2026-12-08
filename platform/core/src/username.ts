export const USERNAME_MAX_LENGTH = 64;
export const USERNAME_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/;
export const USERNAME_HELP = "What you'll type to sign in. Lowercase letters, numbers, dots or dashes.";
export const USERNAME_RULE =
	"Use up to 64 lowercase letters, numbers, dots or dashes, starting and ending with a letter or number.";
export const DISPLAY_NAME_HELP = "How your name appears to other people.";

export function usernameProblem(value: string): string | null {
	if (value.length === 0) return "Enter a username.";
	if (value !== value.toLowerCase()) return "Use lowercase letters only.";
	if (/\s/.test(value)) return "Usernames can't contain spaces.";
	if (!USERNAME_PATTERN.test(value)) return USERNAME_RULE;
	return null;
}

export function suggestUsername(raw: string | null | undefined, fallback = "admin"): string {
	const candidate = (raw ?? "")
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^a-z0-9.-]+/g, "-")
		.replace(/[.-]{2,}/g, "-")
		.slice(0, USERNAME_MAX_LENGTH)
		.replace(/^[.-]+|[.-]+$/g, "");
	return USERNAME_PATTERN.test(candidate) ? candidate : fallback;
}
