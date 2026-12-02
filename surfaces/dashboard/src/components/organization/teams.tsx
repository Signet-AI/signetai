import { useState } from "react";
import { getJSONResult } from "@/lib/api";
import { Action, Message, OrganizationBlock, TextField } from "./controls";

export function CreateTeam({ refresh }: { refresh: () => void }) {
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const create = async () => {
		setBusy(true);
		const result = await getJSONResult("/api/org/groups", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name, description }),
		});
		setBusy(false);
		setError(result.error);
		if (result.data) {
			setName("");
			setDescription("");
			refresh();
		}
	};
	return (
		<OrganizationBlock title="Create a team">
			<TextField label="Team name" value={name} onChange={setName} />
			<TextField label="Team description" value={description} onChange={setDescription} />
			<Action disabled={busy || !name.trim()} onClick={() => void create()}>
				Create team
			</Action>
			<Message error={error} />
		</OrganizationBlock>
	);
}
