import "../../support/connector-safety.js";
import { test } from "bun:test";
import { withFixture } from "./acceptance-scenarios";
import { checkNoninterference } from "./noninterference";

test(
	"AC4 hidden HR evidence and derivations do not interfere with any read surface",
	() => withFixture(checkNoninterference),
	300_000,
);
