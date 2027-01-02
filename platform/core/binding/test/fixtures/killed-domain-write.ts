import { domainCommand, open } from "@signet/core-binding";

const [path, command] = process.argv.slice(2);
if (path === undefined || command === undefined) throw new Error("killed-domain-write <path> <command>");
const now = "2026-12-28T00:00:00.000Z";
const handle = open(path, { now, networkFilesystem: false, lock: "external" });
domainCommand(handle, JSON.parse(command), { grantedMs: 5000, waitedMs: 0 });
process.kill(process.pid, "SIGKILL");
