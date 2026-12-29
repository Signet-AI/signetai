export function isSkillName(name: string): boolean {
	return /^[^./\\\0][^/\\\0]*$/.test(name) && !name.includes("..");
}
