// The parts of an MLS message (RFC 9420) that travel in the clear: which kind of message it is,
// the group and the epoch it belongs to, and for a handshake message its content type. Reading
// them takes no secret; the content itself stays opaque to the server.

const MLS10 = 1;

export const WIRE_FORMAT = { publicMessage: 1, privateMessage: 2, groupInfo: 4 } as const;
export const CONTENT_TYPE = { application: 1, proposal: 2, commit: 3 } as const;

const SENDER_MEMBER = 1;
const SENDER_EXTERNAL = 2;

export type MlsHeader = { wireFormat: number; groupId: string; epoch: number; contentType?: number };

class Reader {
	#offset = 0;
	readonly #bytes: Buffer;

	constructor(bytes: Buffer) {
		this.#bytes = bytes;
	}

	#take(length: number): Buffer {
		if (length < 0 || this.#offset + length > this.#bytes.length) throw new RangeError('truncated');

		const part = this.#bytes.subarray(this.#offset, this.#offset + length);

		this.#offset += length;

		return part;
	}

	u8(): number {
		return this.#take(1)[0];
	}

	u16(): number {
		return this.#take(2).readUInt16BE(0);
	}

	u32(): number {
		return this.#take(4).readUInt32BE(0);
	}

	u64(): number {
		const value = this.#take(8).readBigUInt64BE(0);

		if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('epoch out of range');

		return Number(value);
	}

	// A vector with the variable-length size prefix of RFC 9420 section 2.1.2.
	vector(): Buffer {
		const first = this.u8();
		const prefix = first >> 6;

		if (prefix === 0) return this.#take(first & 0x3f);
		if (prefix === 1) return this.#take(((first & 0x3f) << 8) | this.u8());
		if (prefix === 2) return this.#take((((first & 0x3f) << 24) >>> 0) + (this.u8() << 16) + (this.u8() << 8) + this.u8());

		throw new RangeError('invalid length prefix');
	}
}

// Plain base64 with its padding, as the client writes it. Node skips characters outside the
// alphabet where the browser refuses the whole string, so anything else would pass here and fail
// in every client.
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export const readMlsHeader = (encoded: string): MlsHeader | undefined => {
	if (encoded.length % 4 !== 0 || !BASE64.test(encoded)) return undefined;

	try {
		const reader = new Reader(Buffer.from(encoded, 'base64'));

		if (reader.u16() !== MLS10) return undefined;

		const wireFormat = reader.u16();

		switch (wireFormat) {
			case WIRE_FORMAT.publicMessage: {
				const groupId = reader.vector().toString('hex');
				const epoch = reader.u64();
				const senderType = reader.u8();

				if (senderType === SENDER_MEMBER || senderType === SENDER_EXTERNAL) reader.u32();

				reader.vector();

				return { wireFormat, groupId, epoch, contentType: reader.u8() };
			}

			case WIRE_FORMAT.privateMessage: {
				const groupId = reader.vector().toString('hex');
				const epoch = reader.u64();

				return { wireFormat, groupId, epoch, contentType: reader.u8() };
			}

			case WIRE_FORMAT.groupInfo: {
				if (reader.u16() !== MLS10) return undefined;

				reader.u16();

				const groupId = reader.vector().toString('hex');

				return { wireFormat, groupId, epoch: reader.u64() };
			}

			default:
				return undefined;
		}
	} catch {
		return undefined;
	}
};

export const isCommit = (header: MlsHeader | undefined): header is MlsHeader =>
	(header?.wireFormat === WIRE_FORMAT.publicMessage || header?.wireFormat === WIRE_FORMAT.privateMessage) &&
	header.contentType === CONTENT_TYPE.commit;

export const isGroupInfo = (header: MlsHeader | undefined): header is MlsHeader =>
	header?.wireFormat === WIRE_FORMAT.groupInfo;
