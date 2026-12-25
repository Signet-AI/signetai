import "../../support/connector-safety.js";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { attribution, binding, deactivate, propagation, withFixture } from "./acceptance-scenarios";
import { checkNoninterference } from "./noninterference";

test(
	"AC9 single-agent organization preserves isolation, attribution, and revocation",
	() =>
		withFixture(async (fixture) => {
			for (const name of ["alice", "bob", "carol"])
				assert.equal(
					fixture.user(name).agentId,
					"default",
					"single-agent fixture must actually share one organization agent",
				);
			await binding(fixture);
			await checkNoninterference(fixture);
			await propagation(fixture);
			await attribution(fixture);
			await deactivate(fixture);
		}, "single"),
	420_000,
);
