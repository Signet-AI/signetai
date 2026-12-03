export interface WriteProjectMessage {
	readonly kind: "resolved_write_project";
	readonly value: string | null;
}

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

	static fromOwnerMessage(message: unknown): WriteProject {
		if (
			typeof message !== "object" ||
			message === null ||
			Object.keys(message).sort().join(",") !== "kind,value" ||
			!("kind" in message) ||
			message.kind !== "resolved_write_project" ||
			!("value" in message) ||
			(message.value !== null && typeof message.value !== "string")
		)
			throw new Error("write_project_unresolved");
		return new WriteProject(message.value);
	}

	toOwnerMessage(): WriteProjectMessage {
		return { kind: "resolved_write_project", value: this.#value };
	}
}

export function requireWriteProject(project: unknown): WriteProject {
	if (!(project instanceof WriteProject)) throw new Error("write_project_unresolved");
	return project;
}
