function fraction(key: Uint8Array | null, width: number): bigint {
	let value = 0n;
	for (const byte of key ?? []) value = (value << 8n) | BigInt(byte);
	return value << BigInt(8 * (width - (key?.length ?? 0)));
}

export function positionsBetween(before: Uint8Array | null, after: Uint8Array | null, count: number): Buffer[] {
	if (!count) return [];
	let width = Math.max(before?.length ?? 0, after?.length ?? 0);
	let left = fraction(before, width);
	let right = after ? fraction(after, width) : 1n << BigInt(8 * width);
	if (left >= right) throw new RangeError("Transcript position bounds are not increasing");
	const divisor = BigInt(count + 1);
	while (right - left < divisor) {
		width++;
		left <<= 8n;
		right <<= 8n;
	}
	const step = right - left;
	return Array.from({ length: count }, (_, i) => {
		const value = left + (step * BigInt(i + 1)) / divisor;
		const key = Buffer.from(value.toString(16).padStart(width * 2, "0"), "hex");
		let end = key.length;
		while (key[end - 1] === 0) end--;
		return key.subarray(0, end);
	});
}
