import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classificationFixture } from "./test-support/classification-fixture.test";
import { classificationCall, classificationRead } from "./classifications";
import { classificationPrincipal } from "./test-support/native-classification.test";
import { initDbAccessorLite, closeDbAccessor } from "../../db/owner/accessor";
import { createDbOwnerClient } from "../../db/owner/client";
import {
	createDbOwnerMaintenance,
	registerDbOwnerMaintenance,
	closeRegisteredDbOwnerMaintenance,
} from "../../db/maintenance/maintenance";

test("readable compartment reads overtake queued maintenance work", async () => {
	const directory = mkdtempSync(join(tmpdir(), "classification-lane-")),
		path = join(directory, "memory.db");
	const db = classificationFixture();
	const alice = classificationPrincipal(db, { userId: "alice" });
	db.prepare("VACUUM INTO ?").run(path);
	db.close();
	const owner = createDbOwnerClient({ dbPath: path });
	try {
		await owner.initialize(directory);
		initDbAccessorLite(
			path,
			"builtin:sqlite-vec",
			() => owner.health(),
			() => owner.retireWrites(),
		);
		registerDbOwnerMaintenance(createDbOwnerMaintenance({ dbPath: path, owner }));
		await owner.start();
		const first = owner.submit(
			{ kind: "sleep", durationMs: 100 },
			{ operation: "test.first", lane: "maintenance", deadlineMs: 5000, estimatedWorkUnits: 1 },
		);
		for (let n = 0; owner.health().activeJobId !== first.job.id; n++) {
			if (n > 100) throw new Error("first job never active");
			await Bun.sleep(2);
		}
		const second = owner.submit(
			{ kind: "sleep", durationMs: 100 },
			{ operation: "test.second", lane: "maintenance", deadlineMs: 5000, estimatedWorkUnits: 1 },
		);
		const read = classificationCall(classificationRead(alice, { op: "readable" }));
		expect(await Promise.race([read.then(() => "read"), second.result.then(() => "maintenance")])).toBe("read");
		await Promise.all([first.result, second.result, read]);
	} finally {
		await closeRegisteredDbOwnerMaintenance();
		await closeDbAccessor();
		await owner.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 10000);
