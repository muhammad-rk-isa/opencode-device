import type { DeviceOrientation } from "../types";

export const ORIENTATION_ORDER: readonly DeviceOrientation[] = [
	"portrait",
	"landscape_left",
	"portrait_upside_down",
	"landscape_right",
];

export const ORIENTATION_TO_CODE: Record<DeviceOrientation, number> = {
	portrait: 0,
	landscape_left: 1,
	portrait_upside_down: 2,
	landscape_right: 3,
};

export const CODE_TO_ORIENTATION: Record<number, DeviceOrientation> = {
	0: "portrait",
	1: "landscape_left",
	2: "portrait_upside_down",
	3: "landscape_right",
};

/** Bottom 7% of the screen triggers iOS Home-indicator edge swipe (HID edge = 3). */
export const IOS_HOME_INDICATOR_BAND = 0.93;
export const IOS_HID_EDGE_BOTTOM = 3;

export function clamp01(v: number): number {
	if (!Number.isFinite(v)) {
		return 0;
	}

	return Math.max(0, Math.min(1, v));
}

export function nextOrientation(current: DeviceOrientation): DeviceOrientation {
	const idx = ORIENTATION_ORDER.indexOf(current);

	return ORIENTATION_ORDER[(idx + 1) % ORIENTATION_ORDER.length];
}

/**
 * Maps normalized display coordinates [0, 1] (top-left origin in the viewer)
 * into raw portrait-sensor coordinates for iOS Simulator HID injection.
 */
export function displayToRawPoint(
	nx: number,
	ny: number,
	orientation: DeviceOrientation
): { x: number; y: number } {
	const x = clamp01(nx);
	const y = clamp01(ny);

	switch (orientation) {
		case "portrait": {
			return { x, y };
		}

		case "landscape_left": {
			return { x: 1 - y, y: x };
		}

		case "portrait_upside_down": {
			return { x: 1 - x, y: 1 - y };
		}

		case "landscape_right": {
			return { x: y, y: 1 - x };
		}
	}
}

export function detectIosHomeEdge(
	ny: number,
	phase: "down" | "move" | "up"
): number | undefined {
	if (phase === "down" && clamp01(ny) >= IOS_HOME_INDICATOR_BAND) {
		return IOS_HID_EDGE_BOTTOM;
	}

	return undefined;
}
