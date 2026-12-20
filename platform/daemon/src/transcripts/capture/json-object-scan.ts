const State = {
	Start: 0,
	KeyOrEnd: 1,
	Key: 2,
	Colon: 3,
	Value: 4,
	ValueOrEnd: 5,
	After: 6,
	String: 7,
	Escape: 8,
	Unicode: 9,
	Minus: 10,
	Zero: 11,
	Int: 12,
	Dot: 13,
	Frac: 14,
	ExpMark: 15,
	ExpSign: 16,
	Exp: 17,
	Literal: 18,
	Done: 19,
	Invalid: 20,
} as const;

type State = (typeof State)[keyof typeof State];

const OBJECT = 1;
const ARRAY = 0;
const LITERALS: Readonly<Record<number, string>> = { 116: "true", 102: "false", 110: "null" };

function isWhitespace(byte: number): boolean {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function isDigit(byte: number): boolean {
	return byte >= 0x30 && byte <= 0x39;
}

function isHex(byte: number): boolean {
	return isDigit(byte) || (byte >= 0x41 && byte <= 0x46) || (byte >= 0x61 && byte <= 0x66);
}

export class JsonObjectScan {
	private state: State = State.Start;
	private stack = new Uint8Array(64);
	private depth = 0;
	private inKey = false;
	private hexLeft = 0;
	private literal = "";
	private literalAt = 0;

	get complete(): boolean {
		return this.state === State.Done;
	}

	push(bytes: Uint8Array): boolean {
		for (let index = 0; index < bytes.length; index++) {
			const byte = bytes[index] ?? 0;
			if (this.step(byte)) index--;
			if (this.state === State.Invalid) return false;
		}
		return true;
	}

	private open(kind: number): void {
		if (this.depth === this.stack.length) {
			const grown = new Uint8Array(this.stack.length * 2);
			grown.set(this.stack);
			this.stack = grown;
		}
		this.stack[this.depth++] = kind;
	}

	private closed(): void {
		this.depth--;
		this.state = this.depth === 0 ? State.Done : State.After;
	}

	private startValue(byte: number): void {
		if (byte === 0x7b) {
			this.open(OBJECT);
			this.state = State.KeyOrEnd;
		} else if (byte === 0x5b) {
			this.open(ARRAY);
			this.state = State.ValueOrEnd;
		} else if (byte === 0x22) {
			this.inKey = false;
			this.state = State.String;
		} else if (byte === 0x2d) this.state = State.Minus;
		else if (byte === 0x30) this.state = State.Zero;
		else if (isDigit(byte)) this.state = State.Int;
		else if (LITERALS[byte] !== undefined) {
			this.literal = LITERALS[byte] ?? "";
			this.literalAt = 1;
			this.state = State.Literal;
		} else this.state = State.Invalid;
	}

	private step(byte: number): boolean {
		switch (this.state) {
			case State.Start:
				if (isWhitespace(byte)) return false;
				this.state = byte === 0x7b ? State.KeyOrEnd : State.Invalid;
				if (byte === 0x7b) this.open(OBJECT);
				return false;
			case State.KeyOrEnd:
				if (isWhitespace(byte)) return false;
				if (byte === 0x7d) this.closed();
				else this.beginKey(byte);
				return false;
			case State.Key:
				if (!isWhitespace(byte)) this.beginKey(byte);
				return false;
			case State.Colon:
				if (isWhitespace(byte)) return false;
				this.state = byte === 0x3a ? State.Value : State.Invalid;
				return false;
			case State.ValueOrEnd:
				if (isWhitespace(byte)) return false;
				if (byte === 0x5d) this.closed();
				else this.startValue(byte);
				return false;
			case State.Value:
				if (!isWhitespace(byte)) this.startValue(byte);
				return false;
			case State.After:
				return this.afterValue(byte);
			case State.String:
				return this.inString(byte);
			case State.Escape:
				if (byte === 0x75) {
					this.hexLeft = 4;
					this.state = State.Unicode;
				} else this.state = '"\\/bfnrt'.includes(String.fromCharCode(byte)) ? State.String : State.Invalid;
				return false;
			case State.Unicode:
				if (!isHex(byte)) this.state = State.Invalid;
				else if (--this.hexLeft === 0) this.state = State.String;
				return false;
			case State.Literal:
				if (byte !== this.literal.charCodeAt(this.literalAt)) this.state = State.Invalid;
				else if (++this.literalAt === this.literal.length) this.state = State.After;
				return false;
			case State.Done:
				if (!isWhitespace(byte)) this.state = State.Invalid;
				return false;
			default:
				return this.number(byte);
		}
	}

	private beginKey(byte: number): void {
		if (byte === 0x22) {
			this.inKey = true;
			this.state = State.String;
		} else this.state = State.Invalid;
	}

	private afterValue(byte: number): boolean {
		if (isWhitespace(byte)) return false;
		const inObject = this.stack[this.depth - 1] === OBJECT;
		if (byte === 0x2c) this.state = inObject ? State.Key : State.Value;
		else if (byte === (inObject ? 0x7d : 0x5d)) this.closed();
		else this.state = State.Invalid;
		return false;
	}

	private inString(byte: number): boolean {
		if (byte === 0x22) this.state = this.inKey ? State.Colon : State.After;
		else if (byte === 0x5c) this.state = State.Escape;
		else if (byte < 0x20) this.state = State.Invalid;
		return false;
	}

	private number(byte: number): boolean {
		switch (this.state) {
			case State.Minus:
				if (byte === 0x30) this.state = State.Zero;
				else this.state = isDigit(byte) ? State.Int : State.Invalid;
				return false;
			case State.Zero:
				if (byte === 0x2e) this.state = State.Dot;
				else if (byte === 0x65 || byte === 0x45) this.state = State.ExpMark;
				else this.state = State.After;
				return this.state === State.After;
			case State.Int:
				if (isDigit(byte)) return false;
				if (byte === 0x2e) this.state = State.Dot;
				else if (byte === 0x65 || byte === 0x45) this.state = State.ExpMark;
				else this.state = State.After;
				return this.state === State.After;
			case State.Dot:
				this.state = isDigit(byte) ? State.Frac : State.Invalid;
				return false;
			case State.Frac:
				if (isDigit(byte)) return false;
				if (byte === 0x65 || byte === 0x45) this.state = State.ExpMark;
				else this.state = State.After;
				return this.state === State.After;
			case State.ExpMark:
				if (byte === 0x2b || byte === 0x2d) this.state = State.ExpSign;
				else this.state = isDigit(byte) ? State.Exp : State.Invalid;
				return false;
			case State.ExpSign:
				this.state = isDigit(byte) ? State.Exp : State.Invalid;
				return false;
			case State.Exp:
				if (isDigit(byte)) return false;
				this.state = State.After;
				return true;
			default:
				this.state = State.Invalid;
				return false;
		}
	}
}
