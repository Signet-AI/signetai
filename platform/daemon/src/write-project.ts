export class WriteProject {
	readonly #value: string | null;

	private constructor(value: string | null) {
		this.#value = value;
	}

	get value(): string | null {
		return this.#value;
	}

	static fromPrincipal(project: string | undefined): WriteProject {
		return new WriteProject(project ?? null);
	}

	static fromSource(project: string | null): WriteProject {
		return new WriteProject(project);
	}
}

export function requireWriteProject(project: unknown): WriteProject {
	if (!(project instanceof WriteProject)) throw new Error("write_project_unresolved");
	return project;
}
