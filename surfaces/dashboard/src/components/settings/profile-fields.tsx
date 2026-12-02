import type { FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { SettingRow } from "./controls";

export function ProfileFields({
	name,
	email,
	editableFields,
	ssoManaged,
	busy,
	onNameChange,
	onSubmit,
}: {
	readonly name: string;
	readonly email: string;
	readonly editableFields: readonly string[];
	readonly ssoManaged: boolean;
	readonly busy: boolean;
	readonly onNameChange: (value: string) => void;
	readonly onSubmit: (event: FormEvent) => void;
}) {
	const editable = !ssoManaged && editableFields.includes("displayName");
	return (
		<form aria-label="Edit profile" className="flex flex-col" onSubmit={onSubmit}>
			<SettingRow
				title={<label htmlFor="profile-name">Name</label>}
				desc={ssoManaged ? "Managed by your identity provider" : "Shown on memories you write and in the people list."}
			>
				<div className="settings-control">
					<Input
						id="profile-name"
						name="displayName"
						value={name}
						required
						maxLength={128}
						readOnly={!editable}
						onChange={(event) => onNameChange(event.target.value)}
					/>
				</div>
			</SettingRow>
			<SettingRow title={<label htmlFor="profile-email">Email</label>} desc="Ask an administrator to change your email">
				<div className="settings-control">
					<Input id="profile-email" name="email" type="email" value={email} maxLength={320} readOnly />
				</div>
			</SettingRow>
			{!ssoManaged && editableFields.length > 0 && (
				<div className="flex justify-end pt-2">
					<Button type="submit" size="compact" disabled={busy}>
						{busy ? "Saving…" : "Save profile"}
					</Button>
				</div>
			)}
		</form>
	);
}
