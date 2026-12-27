#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { runConnectorInstaller } from "@signet/connector-base";
import { OpenClawConnector } from "../dist/index.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));

runConnectorInstaller(
	"openclaw",
	class extends OpenClawConnector {
		constructor() {
			super({ version });
		}
	},
);
