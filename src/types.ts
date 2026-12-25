export type DevicePlatform = "ios" | "android";

export type DeviceOrientation =
	| "portrait"
	| "landscape_left"
	| "portrait_upside_down"
	| "landscape_right";

export type DeviceHostStatusKind =
	| "disabled"
	| "idle"
	| "starting"
	| "ready"
	| "failed";

export interface DeviceSummary {
	hostId: string;
	id: string;
	platform: DevicePlatform;
	name: string;
	version: string;
	booted: boolean;
	physical: boolean;
}

export interface DeviceSession {
	sessionId: string;
	hostId: string;
	deviceId: string;
	platform: DevicePlatform;
	name: string;
	openedAt: number;
	openedByAgent: boolean;
	agentDeviceSession?: string;
}

export interface BootingDevice {
	sessionId: string;
	hostId: string;
	deviceId: string;
	name: string;
	platform: DevicePlatform;
}

export interface DeviceSettings {
	enableDeviceSupport: boolean;
	enableAgentDeviceAccess: boolean;
	autoShowFloatingPreview: boolean;
	maxFps: number;
	maxDimension: number;
}

export interface DeviceServiceState {
	hostStatus: DeviceHostStatusKind;
	hostStatusDetail?: string;
	devices: DeviceSummary[];
	sessions: DeviceSession[];
	bootingDevices: BootingDevice[];
	deviceSupportEnabled: boolean;
	agentAccessEnabled: boolean;
	autoShowFloatingPreview: boolean;
	maxFps: number;
	bridgeWsUrl: string | null;
	bridgeToken: string | null;
	prerequisites: {
		androidAvailable: boolean;
		androidDetail?: string;
		iosAvailable: boolean;
		iosDetail?: string;
		ffmpegAvailable: boolean;
		agentDeviceAvailable: boolean;
	};
	revision: number;
}

export interface DeviceDetail {
	hostId: string;
	deviceId: string;
	platform: DevicePlatform;
	appearance?: "light" | "dark";
	orientation?: DeviceOrientation;
	networkEnabled?: boolean;
	foregroundApp?: string | null;
}

export type DeviceActionPayload =
	| { type: "setAppearance"; value: "light" | "dark" }
	| { type: "setOrientation"; value: DeviceOrientation }
	| { type: "setNetwork"; value: boolean }
	| { type: "setLocation"; latitude: number; longitude: number }
	| { type: "clearLocation" }
	| {
			type: "setPermission";
			appId: string;
			permission: string;
			action: "grant" | "revoke" | "reset";
	  }
	| { type: "openUrl"; url: string }
	| { type: "launchApp"; appId: string }
	| { type: "terminateApp"; appId: string }
	| { type: "relaunchApp"; appId: string }
	| { type: "sendPush"; appId: string; alert: string };

export interface DeviceScreenshotResult {
	mimeType: "image/png";
	data: string; // base64
	width: number;
	height: number;
	savedPath?: string;
}

export interface AccessibilityNode {
	label?: string;
	text?: string;
	role?: string;
	frame: { x: number; y: number; width: number; height: number };
}

export interface AccessibilitySnapshot {
	width: number;
	height: number;
	nodes: AccessibilityNode[];
}

export type ButtonName =
	| "home"
	| "back"
	| "recents"
	| "app_switcher"
	| "power"
	| "volume_up"
	| "volume_down";

export interface TouchInput {
	phase: "down" | "move" | "up";
	nx: number;
	ny: number;
	alt?: boolean;
}

export interface ScrollInput {
	nx: number;
	ny: number;
	dx: number;
	dy: number;
}

export interface KeyInput {
	phase: "down" | "up";
	key: string;
	text?: string;
	shift?: boolean;
	ctrl?: boolean;
	alt?: boolean;
	meta?: boolean;
	mod?: boolean;
}

export type BridgeClientMessage =
	| {
			t: "touch";
			phase: "down" | "move" | "up";
			nx: number;
			ny: number;
			alt?: boolean;
	  }
	| { t: "scroll"; nx: number; ny: number; dx: number; dy: number }
	| {
			t: "key";
			phase: "down" | "up";
			key: string;
			text?: string;
			shift?: boolean;
			ctrl?: boolean;
			alt?: boolean;
			meta?: boolean;
			mod?: boolean;
	  }
	| { t: "paste"; text: string }
	| { t: "button"; name: ButtonName }
	| { t: "rotate"; orientation?: DeviceOrientation }
	| { t: "ack" };

export interface BridgeStatusMessage {
	state: "connecting" | "streaming" | "reconnecting" | "error";
	detail?: string;
	inputReady: boolean;
	orientation: DeviceOrientation;
	width: number;
	height: number;
	fps: number;
	backend: string;
}
