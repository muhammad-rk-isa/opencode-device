import type {
	AccessibilitySnapshot,
	ButtonName,
	DeviceActionPayload,
	DeviceDetail,
	DeviceOrientation,
	DevicePlatform,
	DeviceScreenshotResult,
	DeviceSummary,
	KeyInput,
	ScrollInput,
	TouchInput,
} from "../types";

export interface StreamFrame {
	jpeg: Buffer;
	width: number;
	height: number;
	orientation: DeviceOrientation;
}

export interface StreamCallbacks {
	onFrame: (frame: StreamFrame) => void;
	onStatus: (status: {
		state: "connecting" | "streaming" | "reconnecting" | "error";
		detail?: string;
		inputReady: boolean;
		orientation: DeviceOrientation;
		backend: string;
	}) => void;
	onClose?: (reason?: string) => void;
}

export interface ActiveDeviceStream {
	readonly deviceId: string;
	readonly platform: DevicePlatform;
	sendTouch(input: TouchInput): void;
	sendScroll(input: ScrollInput): void;
	sendKey(input: KeyInput): void;
	sendText(text: string): void;
	sendButton(button: ButtonName): void;
	rotate(orientation?: DeviceOrientation): void;
	stop(): Promise<void>;
}

export interface DeviceDriver {
	readonly platform: DevicePlatform;
	listDevices(hostId: string): Promise<DeviceSummary[]>;
	bootDevice(device: DeviceSummary): Promise<string>;
	shutdownDevice(device: DeviceSummary): Promise<void>;
	startStream(
		device: DeviceSummary,
		opts: { maxFps: number; maxDimension: number },
		callbacks: StreamCallbacks
	): Promise<ActiveDeviceStream>;
	screenshot(device: DeviceSummary): Promise<DeviceScreenshotResult>;
	getDetail(device: DeviceSummary): Promise<DeviceDetail>;
	performAction(
		device: DeviceSummary,
		action: DeviceActionPayload
	): Promise<DeviceDetail>;
	getAccessibility(device: DeviceSummary): Promise<AccessibilitySnapshot>;
	tap(device: DeviceSummary, nx: number, ny: number): Promise<void>;
	swipe(
		device: DeviceSummary,
		fromX: number,
		fromY: number,
		toX: number,
		toY: number,
		durationMs?: number
	): Promise<void>;
	typeText(device: DeviceSummary, text: string): Promise<void>;
	pressButton(device: DeviceSummary, button: ButtonName): Promise<void>;
	dispose(): Promise<void>;
}
