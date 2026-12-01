import { appendFileSync } from "node:fs";

const target = process.env.SIGNET_TEST_EVENT_LOOP_PROBE;
if (target) {
	appendFileSync(target, `${Date.now()} 0\n`);
	let last = performance.now();
	const timer = setInterval(() => {
		const now = performance.now();
		const blocked = now - last - 10;
		last = now;
		if (blocked > 50) appendFileSync(target, `${Date.now()} ${Math.round(blocked)}\n`);
	}, 10);
	timer.unref();
}
