function fraction(key: Uint8Array | null, width: number): bigint {
	let value = 0n;
	for (const byte of key ?? []) value = (value << 8n) | BigInt(byte);
	return value << BigInt(8 * (width - (key?.length ?? 0)));
}

export function positionsBetween(before: Uint8Array | null, after: Uint8Array | null, count: number): Buffer[] {
	if (!count) return [];
	const open = !before || !after;
	let width = Math.max(open ? 8 : 0, before?.length ?? 0, after?.length ?? 0);
	let left = fraction(before, width);
	let right = after ? fraction(after, width) : 1n << BigInt(8 * width);
	if (left >= right) throw new RangeError("Transcript position bounds are not increasing");
	let divisor = BigInt(count + 1);
	if (open) {
		const step = 1n << 32n;
		if (!before && !after) left = right / 2n - step;
		while (right - left <= step * BigInt(count)) {
			width++;
			left <<= 8n;
			right <<= 8n;
		}
		divisor = 1n;
		if (after) left = right - step * BigInt(count + 1);
		right = left + step;
	}
	while (right - left < divisor) {
		width++;
		left <<= 8n;
		right <<= 8n;
	}
	const span = right - left;
	return Array.from({ length: count }, (_, i) => {
		const value = left + (span * BigInt(i + 1)) / divisor;
		const key = Buffer.from(value.toString(16).padStart(width * 2, "0"), "hex");
		let end = key.length;
		while (key[end - 1] === 0) end--;
		return key.subarray(0, end);
	});
}
