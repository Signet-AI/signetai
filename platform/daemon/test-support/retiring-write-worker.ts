import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const dbPath = process.env.SIGNET_DB_OWNER_DB_PATH;
if (dbPath === undefined) throw new Error("Missing fixture database path");
const entered = join(dirname(dbPath), "entered");
const release = join(dirname(dbPath), "release");
const command = process.env.SIGNET_TEST_RETIRE_COMMAND;
const onCommand = (chunk: string): void => {
	if (chunk.includes(`"type":"${command}"`)) writeFileSync(release, "");
};
if (command === "eof") process.stdin.once("end", () => writeFileSync(release, ""));
else process.stdin.on("data", onCommand);
writeFileSync(entered, "");
const deadline = Date.now() + 10_000;
while (!existsSync(release) && Date.now() < deadline) await Bun.sleep(5);
if (!existsSync(release)) throw new Error("Projection import was not released");

export { executeEmbeddingProjection } from "../src/embeddings/vectors/projection-owner";
export { activeMemoryStateSql, hybridRecall } from "../src/recall/search/memory-search";
export { connectorErrorsInOwner } from "../src/auth/audit-owner";
