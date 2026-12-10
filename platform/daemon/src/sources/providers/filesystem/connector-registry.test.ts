import { initTestDbAccessor } from "../../../runtime/testing/db-owner-fixture";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDbAccessor, getDbAccessor } from "../../../db/owner/accessor";
import { getConnector, getConnectorDocumentCount } from "./connector-registry";

const roots: string[] = [];
afterEach(async () => {
	await closeDbAccessor();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function accessorWithConnectors(configs: Readonly<Record<string, string>>) {
	const root = mkdtempSync(join(tmpdir(), "signet-connector-registry-"));
	roots.push(root);
	await initTestDbAccessor(join(root, "signet.db"));
	const accessor = getDbAccessor();
	accessor.withWriteTx((db) => {
		for (const [id, config] of Object.entries(configs))
			db.prepare(
				"INSERT INTO connectors(id,provider,config_json,created_at,updated_at) VALUES (?,'filesystem',?,'now','now')",
			).run(id, config);
	});
	return accessor;
}

test("a missing connector is reported as absent rather than a null row", async () => {
	const accessor = await accessorWithConnectors({ present: JSON.stringify({ settings: { path: "/vault" } }) });
	expect(getConnector(accessor, "missing")).toBeUndefined();
	expect(getConnector(accessor, "present")?.id).toBe("present");
});

test("document counts are zero for missing connectors and unreadable configs", async () => {
	const accessor = await accessorWithConnectors({
		malformed: "{",
		pathless: JSON.stringify({ settings: {} }),
		present: JSON.stringify({ settings: { path: "/vault" } }),
	});
	expect(getConnectorDocumentCount(accessor, "missing")).toBe(0);
	expect(getConnectorDocumentCount(accessor, "malformed")).toBe(0);
	expect(getConnectorDocumentCount(accessor, "pathless")).toBe(0);
	expect(getConnectorDocumentCount(accessor, "present")).toBe(0);
});
