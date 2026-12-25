/**
 * Strict JPEG frame extractor for raw MJPEG pipes (ffmpeg image2pipe)
 * and HTTP multipart/x-mixed-replace streams (serve-sim /stream.mjpeg).
 *
 * Never emits partial/corrupted frames: only emits complete SOI (0xFF 0xD8)
 * through EOI (0xFF 0xD9) buffers.
 */
export class JpegStreamParser {
	private buffer: Buffer = Buffer.alloc(0);
	private readonly maxBufferBytes: number;

	constructor(
		private readonly onFrame: (
			jpeg: Buffer,
			width: number,
			height: number
		) => void,
		maxBufferBytes = 8 * 1024 * 1024
	) {
		this.maxBufferBytes = maxBufferBytes;
	}

	public push(chunk: Buffer): void {
		if (chunk.length === 0) {
			return;
		}

		this.buffer =
			this.buffer.length === 0
				? Buffer.from(chunk)
				: Buffer.concat([this.buffer, chunk]);

		if (this.buffer.length > this.maxBufferBytes) {
			// Drop oldest data up to the last SOI marker to prevent unbounded memory growth
			const lastSoi = findLastMarker(this.buffer, 0xff, 0xd8);
			this.buffer =
				lastSoi >= 0 ? this.buffer.subarray(lastSoi) : Buffer.alloc(0);
		}

		while (this.buffer.length >= 4) {
			const soi = findMarker(this.buffer, 0xff, 0xd8, 0);

			if (soi < 0) {
				// Keep the last byte in case it's 0xFF of a split SOI
				this.buffer =
					this.buffer.at(-1) === 0xff
						? this.buffer.subarray(-1)
						: Buffer.alloc(0);

				return;
			}

			if (soi > 0) {
				this.buffer = this.buffer.subarray(soi);
			}

			const eoi = findMarker(this.buffer, 0xff, 0xd9, 2);

			if (eoi < 0) {
				return; // Wait for more bytes
			}

			const frameEnd = eoi + 2;
			const frame = Buffer.from(this.buffer.subarray(0, frameEnd));
			this.buffer = this.buffer.subarray(frameEnd);

			const dims = parseJpegDimensions(frame);
			this.onFrame(frame, dims.width, dims.height);
		}
	}

	public reset(): void {
		this.buffer = Buffer.alloc(0);
	}
}

function findMarker(
	buf: Buffer,
	b0: number,
	b1: number,
	start: number
): number {
	const limit = buf.length - 1;

	for (let i = start; i < limit; i++) {
		if (buf[i] === b0 && buf[i + 1] === b1) {
			return i;
		}
	}

	return -1;
}

function findLastMarker(buf: Buffer, b0: number, b1: number): number {
	for (let i = buf.length - 2; i >= 0; i--) {
		if (buf[i] === b0 && buf[i + 1] === b1) {
			return i;
		}
	}

	return -1;
}

/**
 * Extracts width and height from JPEG SOF0/SOF1/SOF2 markers.
 */
export function parseJpegDimensions(buf: Buffer): {
	width: number;
	height: number;
} {
	if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
		return { width: 0, height: 0 };
	}

	let offset = 2;

	while (offset + 4 < buf.length) {
		if (buf[offset] !== 0xff) {
			offset++;
			continue;
		}

		while (offset < buf.length && buf[offset] === 0xff) {
			offset++;
		}

		if (offset >= buf.length) {
			break;
		}

		const marker = buf[offset++];

		// Standalone markers without length
		if (
			marker === 0xd8 ||
			marker === 0xd9 ||
			marker === 0x01 ||
			(marker >= 0xd0 && marker <= 0xd7)
		) {
			continue;
		}

		if (offset + 2 > buf.length) {
			break;
		}

		const segLen = buf.readUInt16BE(offset);

		if (segLen < 2 || offset + segLen > buf.length) {
			break;
		}

		// SOF0 (0xC0), SOF1 (0xC1), SOF2 (0xC2), SOF3 (0xC3)
		if (
			marker === 0xc0 ||
			marker === 0xc1 ||
			marker === 0xc2 ||
			marker === 0xc3
		) {
			if (offset + 7 <= buf.length) {
				const height = buf.readUInt16BE(offset + 3);
				const width = buf.readUInt16BE(offset + 5);

				return { width, height };
			}

			break;
		}

		offset += segLen;
	}

	return { width: 0, height: 0 };
}

export function parsePngDimensions(buf: Buffer): {
	width: number;
	height: number;
} {
	if (
		buf.length >= 24 &&
		buf[0] === 0x89 &&
		buf[1] === 0x50 &&
		buf[2] === 0x4e &&
		buf[3] === 0x47
	) {
		return {
			width: buf.readUInt32BE(16),
			height: buf.readUInt32BE(20),
		};
	}

	return { width: 0, height: 0 };
}
