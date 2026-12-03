import { prepareOwnerDaemonFixture } from "./isolated-owner-daemon-fixture";

await prepareOwnerDaemonFixture();
await import("../../../daemon");
