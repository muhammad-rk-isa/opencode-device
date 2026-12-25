import { clamp01 } from "../orientation";

// scrcpy v3.x control message types
export const SCRCPY_MSG_INJECT_KEYCODE = 0;
export const SCRCPY_MSG_INJECT_TEXT = 1;
export const SCRCPY_MSG_INJECT_TOUCH_EVENT = 2;
export const SCRCPY_MSG_INJECT_SCROLL_EVENT = 3;
export const SCRCPY_MSG_BACK_OR_SCREEN_ON = 4;
export const SCRCPY_MSG_SET_CLIPBOARD = 9;
export const SCRCPY_MSG_ROTATE_DEVICE = 11;

// Android MotionEvent actions
export const AMOTION_EVENT_ACTION_DOWN = 0;
export const AMOTION_EVENT_ACTION_UP = 1;
export const AMOTION_EVENT_ACTION_MOVE = 2;

// Android KeyEvent actions
export const AKEY_EVENT_ACTION_DOWN = 0;
export const AKEY_EVENT_ACTION_UP = 1;

// Android KeyEvent metastate flags
export const AMETA_SHIFT_ON = 0x00_00_00_01;
export const AMETA_ALT_ON = 0x00_00_00_02;
export const AMETA_CTRL_ON = 0x00_00_10_00;
export const AMETA_META_ON = 0x00_01_00_00;

export const SCRCPY_POINTER_ID_PRIMARY = 1n;
export const SCRCPY_POINTER_ID_PINCH = 2n;

export const ANDROID_KEYCODE: Record<string, number> = {
	Home: 3,
	Back: 4,
	ArrowUp: 19,
	ArrowDown: 20,
	ArrowLeft: 21,
	ArrowRight: 22,
	VolumeUp: 24,
	VolumeDown: 25,
	Power: 26,
	Tab: 61,
	" ": 62,
	Space: 62,
	Enter: 66,
	Backspace: 67,
	Escape: 111,
	Delete: 112,
	PageUp: 92,
	PageDown: 93,
	MoveHome: 122,
	End: 123,
	AppSwitch: 187,
};

export function encodeTouchEvent(params: {
	action: number;
	pointerId: bigint;
	nx: number;
	ny: number;
	screenWidth: number;
	screenHeight: number;
	pressure?: number;
}): Buffer {
	const buf = Buffer.alloc(32);
	const w = Math.max(1, Math.round(params.screenWidth));
	const h = Math.max(1, Math.round(params.screenHeight));
	const x = Math.round(clamp01(params.nx) * (w - 1));
	const y = Math.round(clamp01(params.ny) * (h - 1));

	const pressure =
		params.pressure === undefined
			? params.action === AMOTION_EVENT_ACTION_UP
				? 0
				: 0xff_ff
			: Math.max(0, Math.min(0xff_ff, Math.round(params.pressure * 0xff_ff)));

	buf.writeUInt8(SCRCPY_MSG_INJECT_TOUCH_EVENT, 0);
	buf.writeUInt8(params.action, 1);
	buf.writeBigInt64BE(params.pointerId, 2);
	buf.writeInt32BE(x, 10);
	buf.writeInt32BE(y, 14);
	buf.writeUInt16BE(w, 18);
	buf.writeUInt16BE(h, 20);
	buf.writeUInt16BE(pressure, 22);
	buf.writeUInt32BE(0, 24); // actionButton
	buf.writeUInt32BE(0, 28); // buttons

	return buf;
}

/**
 * Encodes scrcpy v3.x INJECT_SCROLL_EVENT (21 bytes).
 * hscroll / vscroll are signed 16-bit fixed-point in [-1, 1] scaled by 0x7FFF.
 */
export function encodeScrollEvent(params: {
	nx: number;
	ny: number;
	screenWidth: number;
	screenHeight: number;
	hscroll: number;
	vscroll: number;
}): Buffer {
	const buf = Buffer.alloc(21);
	const w = Math.max(1, Math.round(params.screenWidth));
	const h = Math.max(1, Math.round(params.screenHeight));
	const x = Math.round(clamp01(params.nx) * (w - 1));
	const y = Math.round(clamp01(params.ny) * (h - 1));

	const clampScroll = (v: number) => Math.max(-1, Math.min(1, v));
	const hs = Math.round(clampScroll(params.hscroll) * 0x7f_ff);
	const vs = Math.round(clampScroll(params.vscroll) * 0x7f_ff);

	buf.writeUInt8(SCRCPY_MSG_INJECT_SCROLL_EVENT, 0);
	buf.writeInt32BE(x, 1);
	buf.writeInt32BE(y, 5);
	buf.writeUInt16BE(w, 9);
	buf.writeUInt16BE(h, 11);
	buf.writeInt16BE(hs, 13);
	buf.writeInt16BE(vs, 15);
	buf.writeUInt32BE(0, 17); // buttons

	return buf;
}

export function encodeKeycodeEvent(params: {
	action: number;
	keycode: number;
	repeat?: number;
	metastate?: number;
}): Buffer {
	const buf = Buffer.alloc(14);
	buf.writeUInt8(SCRCPY_MSG_INJECT_KEYCODE, 0);
	buf.writeUInt8(params.action, 1);
	buf.writeUInt32BE(params.keycode, 2);
	buf.writeUInt32BE(params.repeat ?? 0, 6);
	buf.writeUInt32BE(params.metastate ?? 0, 10);

	return buf;
}

export function encodeTextEvent(text: string): Buffer {
	const textBytes = Buffer.from(text, "utf-8");
	const buf = Buffer.alloc(5 + textBytes.length);
	buf.writeUInt8(SCRCPY_MSG_INJECT_TEXT, 0);
	buf.writeUInt32BE(textBytes.length, 1);
	textBytes.copy(buf, 5);

	return buf;
}

export function encodeBackOrScreenOn(action: number): Buffer {
	const buf = Buffer.alloc(2);
	buf.writeUInt8(SCRCPY_MSG_BACK_OR_SCREEN_ON, 0);
	buf.writeUInt8(action, 1);

	return buf;
}

export function encodeSetClipboard(
	seq: bigint,
	text: string,
	paste: boolean
): Buffer {
	const textBytes = Buffer.from(text, "utf-8");
	const buf = Buffer.alloc(14 + textBytes.length);
	buf.writeUInt8(SCRCPY_MSG_SET_CLIPBOARD, 0);
	buf.writeBigUInt64BE(seq, 1);
	buf.writeUInt8(paste ? 1 : 0, 9);
	buf.writeUInt32BE(textBytes.length, 10);
	textBytes.copy(buf, 14);

	return buf;
}

export function encodeRotateDevice(): Buffer {
	return Buffer.from([SCRCPY_MSG_ROTATE_DEVICE]);
}
