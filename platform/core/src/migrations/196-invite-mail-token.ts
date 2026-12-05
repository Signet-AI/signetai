import type { MigrationArtifacts, MigrationDb } from "./contract";

export const artifacts: MigrationArtifacts = {
	columns: [{ table: "user_invites", column: "mail_token_hash" }],
	indexes: ["idx_user_invites_mail_token"],
};

export function up(db: MigrationDb): void {
	const columns = db.prepare("PRAGMA table_info(user_invites)").all();
	if (!columns.length) return;
	if (!columns.some((column) => column.name === "mail_token_hash"))
		db.exec("ALTER TABLE user_invites ADD COLUMN mail_token_hash TEXT");
	db.exec(
		"CREATE UNIQUE INDEX IF NOT EXISTS idx_user_invites_mail_token ON user_invites (mail_token_hash) WHERE mail_token_hash IS NOT NULL",
	);
}
