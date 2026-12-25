import { describe, expect, test } from "bun:test";

import {
	AMOTION_EVENT_ACTION_DOWN,
	AMOTION_EVENT_ACTION_UP,
	SCRCPY_MSG_BACK_OR_SCREEN_ON,
	SCRCPY_MSG_INJECT_KEYCODE,
	SCRCPY_MSG_INJECT_SCROLL_EVENT,
	SCRCPY_MSG_INJECT_TEXT,
	SCRCPY_MSG_INJECT_TOUCH_EVENT,
	SCRCPY_MSG_ROTATE_DEVICE,
	SCRCPY_MSG_SET_CLIPBOARD,
	SCRCPY_POINTER_ID_PRIMARY,
	encodeBackOrScreenOn,
	encodeKeycodeEvent,
	encodeRotateDevice,
	encodeScrollEvent,
	encodeSetClipboard,
	encodeTextEvent,
	encodeTouchEvent,
} from "../src/drivers/android/scrcpy-protocol";
import {
	JpegStreamParser,
	parseJpegDimensions,
} from "../src/drivers/jpeg-parser";
import {
	detectIosHomeEdge,
	displayToRawPoint,
	nextOrientation,
} from "../src/drivers/orientation";

function makeMinimalJpeg(width: number, height: number): Buffer {
	// SOI + SOF0 segment (length 11: 2 len + 1 precision + 2 height + 2 width + 1 components + 3 comp) + EOI
	const buf = Buffer.alloc(2 + 2 + 11 + 2);
	buf[0] = 0xff;
	buf[1] = 0xd8; // SOI
	buf[2] = 0xff;
	buf[3] = 0xc0; // SOF0
	buf.writeUInt16BE(11, 4);
	buf[6] = 8; // precision
	buf.writeUInt16BE(height, 7);
	buf.writeUInt16BE(width, 9);
	buf[11] = 1; // components
	buf[15] = 0xff;
	buf[16] = 0xd9; // EOI

	return buf;
}

describe("JpegStreamParser", () => {
	test("extracts complete JPEG frames split across arbitrary chunks with multipart headers", () => {
		const received: { bytes: Buffer; w: number; h: number }[] = [];

		const parser = new JpegStreamParser((jpeg, w, h) => {
			received.push({ bytes: jpeg, w, h });
		});

		const f1 = makeMinimalJpeg(1080, 2400);
		const f2 = makeMinimalJpeg(720, 1600);

		const stream = Buffer.concat([
			Buffer.from("--frame\r\nContent-Type: image/jpeg\r\n\r\n"),
			f1,
			Buffer.from("\r\n--frame\r\nContent-Type: image/jpeg\r\n\r\n"),
			f2,
			Buffer.from("\r\n"),
		]);

		// Feed 3 bytes at a time to stress split SOI/EOI markers
		for (let i = 0; i < stream.length; i += 3) {
			parser.push(stream.subarray(i, i + 3));
		}

		expect(received.length).toBe(2);
		expect(received[0].w).toBe(1080);
		expect(received[0].h).toBe(2400);
		expect(received[0].bytes.equals(f1)).toBe(true);
		expect(received[1].w).toBe(720);
		expect(received[1].h).toBe(1600);
		expect(received[1].bytes.equals(f2)).toBe(true);
	});

	test("parseJpegDimensions parses SOF0 width and height", () => {
		const jpeg = makeMinimalJpeg(390, 844);
		expect(parseJpegDimensions(jpeg)).toEqual({ width: 390, height: 844 });
	});
});

describe("orientation & iOS edge detection", () => {
	test("displayToRawPoint remaps all four orientations", () => {
		expect(displayToRawPoint(0.2, 0.3, "portrait")).toEqual({ x: 0.2, y: 0.3 });
		expect(displayToRawPoint(0.2, 0.3, "landscape_left")).toEqual({
			x: 0.7,
			y: 0.2,
		});
		expect(displayToRawPoint(0.2, 0.3, "portrait_upside_down")).toEqual({
			x: 0.8,
			y: 0.7,
		});
		expect(displayToRawPoint(0.2, 0.3, "landscape_right")).toEqual({
			x: 0.3,
			y: 0.8,
		});
	});

	test("detectIosHomeEdge only triggers in bottom 7% band on down", () => {
		expect(detectIosHomeEdge(0.95, "down")).toBe(3);
		expect(detectIosHomeEdge(0.93, "down")).toBe(3);
		expect(detectIosHomeEdge(0.92, "down")).toBeUndefined();
		expect(detectIosHomeEdge(0.95, "move")).toBeUndefined();
		expect(detectIosHomeEdge(0.95, "up")).toBeUndefined();
	});

	test("nextOrientation cycles through all 4 orientations", () => {
		expect(nextOrientation("portrait")).toBe("landscape_left");
		expect(nextOrientation("landscape_left")).toBe("portrait_upside_down");
		expect(nextOrientation("portrait_upside_down")).toBe("landscape_right");
		expect(nextOrientation("landscape_right")).toBe("portrait");
	});
});

describe("scrcpy v3.1 binary control protocol", () => {
	test("encodeTouchEvent produces exact 32-byte big-endian payload", () => {
		const down = encodeTouchEvent({
			action: AMOTION_EVENT_ACTION_DOWN,
			pointerId: SCRCPY_POINTER_ID_PRIMARY,
			nx: 0.5,
			ny: 0.25,
			screenWidth: 1001,
			screenHeight: 2001,
		});

		expect(down.length).toBe(32);
		expect(down.readUInt8(0)).toBe(SCRCPY_MSG_INJECT_TOUCH_EVENT);
		expect(down.readUInt8(1)).toBe(AMOTION_EVENT_ACTION_DOWN);
		expect(down.readBigInt64BE(2)).toBe(1n);
		expect(down.readInt32BE(10)).toBe(500);
		expect(down.readInt32BE(14)).toBe(500);
		expect(down.readUInt16BE(18)).toBe(1001);
		expect(down.readUInt16BE(20)).toBe(2001);
		expect(down.readUInt16BE(22)).toBe(0xff_ff);

		const up = encodeTouchEvent({
			action: AMOTION_EVENT_ACTION_UP,
			pointerId: SCRCPY_POINTER_ID_PRIMARY,
			nx: 0.5,
			ny: 0.25,
			screenWidth: 1001,
			screenHeight: 2001,
		});

		expect(up.readUInt16BE(22)).toBe(0);
	});

	test("encodeScrollEvent produces 21-byte payload with clamped fixed-point deltas", () => {
		const buf = encodeScrollEvent({
			nx: 0.5,
			ny: 0.5,
			screenWidth: 1001,
			screenHeight: 2001,
			hscroll: -1,
			vscroll: 1,
		});

		expect(buf.length).toBe(21);
		expect(buf.readUInt8(0)).toBe(SCRCPY_MSG_INJECT_SCROLL_EVENT);
		expect(buf.readInt16BE(13)).toBe(-0x7f_ff);
		expect(buf.readInt16BE(15)).toBe(0x7f_ff);
	});

	test("encodeKeycodeEvent, encodeTextEvent, encodeSetClipboard, encodeBack, encodeRotate", () => {
		const key = encodeKeycodeEvent({ action: 0, keycode: 66 });
		expect(key.length).toBe(14);
		expect(key.readUInt8(0)).toBe(SCRCPY_MSG_INJECT_KEYCODE);
		expect(key.readUInt32BE(2)).toBe(66);

		const text = encodeTextEvent("hello");
		expect(text.length).toBe(10);
		expect(text.readUInt8(0)).toBe(SCRCPY_MSG_INJECT_TEXT);
		expect(text.readUInt32BE(1)).toBe(5);
		expect(text.subarray(5).toString("utf-8")).toBe("hello");

		const clip = encodeSetClipboard(42n, "hi", true);
		expect(clip.length).toBe(16);
		expect(clip.readUInt8(0)).toBe(SCRCPY_MSG_SET_CLIPBOARD);
		expect(clip.readBigUInt64BE(1)).toBe(42n);
		expect(clip.readUInt8(9)).toBe(1);
		expect(clip.readUInt32BE(10)).toBe(2);

		const back = encodeBackOrScreenOn(0);
		expect(back.length).toBe(2);
		expect(back.readUInt8(0)).toBe(SCRCPY_MSG_BACK_OR_SCREEN_ON);

		const rot = encodeRotateDevice();
		expect(rot.length).toBe(1);
		expect(rot.readUInt8(0)).toBe(SCRCPY_MSG_ROTATE_DEVICE);
	});
});
