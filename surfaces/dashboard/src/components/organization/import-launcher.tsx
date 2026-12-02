import { useState } from "react";
import { SettingRow, SettingsGroup } from "@/components/settings/controls";
import { ConnectSourceDialog } from "@/components/sources/connect-source-dialog";
import { Button } from "@/components/ui/button";
import { NotPermitted } from "@/components/shell/not-permitted";
import { useCan } from "@/lib/session";

export function OrganizationImportLauncher({ onImported }: { onImported: () => void }) {
	const [open, setOpen] = useState(false);
	const allowed = useCan("documents");
	if (!allowed) return <NotPermitted what="Importing files" permission="documents" />;
	return (
		<SettingsGroup title="Import">
			<SettingRow
				title="Import files and transcripts"
				desc="Choose who owns the imported material and who may read it before uploading."
			>
				<Button size="compact" onClick={() => setOpen(true)}>
					Import files or transcripts
				</Button>
			</SettingRow>
			<ConnectSourceDialog open={open} onClose={() => setOpen(false)} onConnected={onImported} />
		</SettingsGroup>
	);
}
