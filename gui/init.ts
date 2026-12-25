import plugin from "@opencode/plugin";
import ui from "@opencode/ui";

type DevicePlatform = "ios" | "android";

type DeviceOrientation =
	| "portrait"
	| "landscape_left"
	| "portrait_upside_down"
	| "landscape_right";

type HostStatusKind = "disabled" | "idle" | "starting" | "ready" | "failed";

interface DeviceSummary {
	hostId: string;
	id: string;
	platform: DevicePlatform;
	name: string;
	version: string;
	booted: boolean;
	physical: boolean;
}

interface DeviceSession {
	sessionId: string;
	hostId: string;
	deviceId: string;
	platform: DevicePlatform;
	name: string;
	openedAt: number;
	openedByAgent: boolean;
	agentDeviceSession?: string;
}

interface BootingDevice {
	sessionId: string;
	hostId: string;
	deviceId: string;
	name: string;
	platform: DevicePlatform;
}

interface DeviceServiceState {
	hostStatus: HostStatusKind;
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
		agentDeviceAvailable?: boolean;
	};
	revision: number;
}

interface DeviceDetail {
	hostId: string;
	deviceId: string;
	platform: DevicePlatform;
	appearance?: "light" | "dark";
	orientation?: DeviceOrientation;
	networkEnabled?: boolean;
	foregroundApp?: string | null;
}

interface AccessibilityNode {
	label?: string;
	text?: string;
	role?: string;
	frame: { x: number; y: number; width: number; height: number };
}

interface AccessibilitySnapshot {
	width: number;
	height: number;
	nodes: AccessibilityNode[];
}

interface SurfaceStreamSlot {
	key: string;
	hostId: string;
	deviceId: string;
	platform: DevicePlatform;
	imageId: ImageId | null;
	ws: WebSocketHandle | null;
	status: "connecting" | "streaming" | "reconnecting" | "error";
	detail: string;
	inputReady: boolean;
	backend: string;
	width: number;
	height: number;
	fps: number;
	orientation: DeviceOrientation;
	pointerDown: boolean;
	lastPointerNx: number;
	lastPointerNy: number;
	decoding: boolean;
	reconnecting: boolean;
	closed: boolean;
}

const FRAME_OPCODE_JPEG = 0x01;
const FRAME_OPCODE_STATUS = 0x03;

const LOCATION_PRESETS = [
	{ label: "San Francisco", lat: 37.7749, lng: -122.4194 },
	{ label: "New York", lat: 40.7128, lng: -74.006 },
	{ label: "London", lat: 51.5074, lng: -0.1278 },
	{ label: "Tokyo", lat: 35.6762, lng: 139.6503 },
];

const IOS_PERMISSIONS = [
	"camera",
	"microphone",
	"photos",
	"contacts",
	"calendar",
	"location",
	"notifications",
	"motion",
];

const ANDROID_PERMISSIONS = [
	"camera",
	"microphone",
	"photos",
	"contacts",
	"calendar",
	"location",
	"notifications",
	"motion",
];

function decodeUtf8(bytes: Uint8Array): string {
	let out = "";
	let i = 0;

	while (i < bytes.length) {
		const b0 = bytes[i++];

		if (b0 < 0x80) {
			out += String.fromCharCode(b0);
		} else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
			const b1 = bytes[i++];
			out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
		} else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
			const b1 = bytes[i++];
			const b2 = bytes[i++];
			out += String.fromCharCode(
				((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f)
			);
		} else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
			const b1 = bytes[i++];
			const b2 = bytes[i++];
			const b3 = bytes[i++];

			const cp =
				(((b0 & 0x07) << 18) |
					((b1 & 0x3f) << 12) |
					((b2 & 0x3f) << 6) |
					(b3 & 0x3f)) -
				0x1_00_00;

			out += String.fromCharCode(0xd8_00 + (cp >> 10), 0xdc_00 + (cp & 0x3_ff));
		}
	}

	return out;
}

export default plugin.defineWindow((ctx) => {
	const Server = ctx.GetService("Server");
	const Sessions = ctx.GetService("Sessions");
	const Layout = ctx.GetService("Layout");
	const Images = ctx.GetService("Images");
	const WebSocketSvc = ctx.GetService("WebSocket");
	const Toast = ctx.GetService("Toast");
	const Menu = ctx.GetService("Menu");

	const changed = ctx.CreateSignal();

	let serviceState: DeviceServiceState | null = null;
	let loading = false;
	let stoppingAll = false;
	const stoppingDeviceKeys: Record<string, boolean> = {};
	let lastError = "";
	let lastHomeAt = 0;

	interface DeviceTabEntry {
		instance: string;
		target: { hostId: string; deviceId: string } | null;
	}

	interface FloatingOverlayState {
		sessionId: string;
		hostId: string;
		deviceId: string;
		platform: DevicePlatform;
		name: string;
		width: number;
		right: number;
		bottom: number;
	}

	const FLOAT_DEFAULT_WIDTH = 250;
	const FLOAT_MIN_SIDE = 140;
	const FLOAT_EDGE_MARGIN = 16;
	const FLOAT_HEADER_HEIGHT = 34;

	let tabSeq = 0;
	const tabsBySession: Record<string, DeviceTabEntry[]> = {};
	const floatingBySession: Record<string, FloatingOverlayState> = {};
	const floatingControlsOpen: Record<string, boolean> = {};
	let floatDraggingSessionId: string | null = null;

	let floatDragStart: {
		width: number;
		height: number;
		right: number;
		bottom: number;
	} | null = null;

	// Active GPU surface streams keyed by slotKey ("panel:..." or "float:...")
	const slots: Record<string, SurfaceStreamSlot> = {};

	// Tools drawer & accessibility overlay state
	let toolsOpen = false;
	let axOverlay = false;
	let axSnapshot: AccessibilitySnapshot | null = null;
	let detailPending = false;
	let detailError = "";
	let screenshotPending = false;
	let activeDetail: DeviceDetail | null = null;
	let detailDeviceKey = "";

	const urlEditor = ctx.CreateEditor();
	const launchEditor = ctx.CreateEditor();
	const latEditor = ctx.CreateEditor();
	const lngEditor = ctx.CreateEditor();
	const permAppEditor = ctx.CreateEditor();
	const pushEditor = ctx.CreateEditor();
	let selectedPermission = "camera";

	function fire() {
		changed.Fire();
	}

	function unwrapPayload<T = any>(raw: any): T | null {
		if (!raw || typeof raw !== "object") {
			return null;
		}

		if ("output" in raw && raw.output && typeof raw.output === "object") {
			return raw.output as T;
		}

		return raw as T;
	}

	function applyServiceState(raw: any): void {
		let candidate = unwrapPayload(raw);

		if (
			candidate &&
			"data" in candidate &&
			candidate.data &&
			typeof candidate.data === "object" &&
			!("devices" in candidate)
		) {
			candidate = candidate.data;
		}

		if (!candidate || typeof candidate !== "object") {
			return;
		}

		const prevWsUrl = serviceState?.bridgeWsUrl ?? null;
		const prevToken = serviceState?.bridgeToken ?? null;

		serviceState = {
			hostStatus: candidate.hostStatus ?? "idle",
			hostStatusDetail: candidate.hostStatusDetail,
			devices: Array.isArray(candidate.devices) ? candidate.devices : [],
			sessions: Array.isArray(candidate.sessions) ? candidate.sessions : [],
			bootingDevices: Array.isArray(candidate.bootingDevices)
				? candidate.bootingDevices
				: [],
			deviceSupportEnabled: Boolean(candidate.deviceSupportEnabled),
			agentAccessEnabled: Boolean(candidate.agentAccessEnabled),
			autoShowFloatingPreview: Boolean(candidate.autoShowFloatingPreview),
			maxFps: typeof candidate.maxFps === "number" ? candidate.maxFps : 60,
			bridgeWsUrl: candidate.bridgeWsUrl ?? null,
			bridgeToken: candidate.bridgeToken ?? null,
			prerequisites: candidate.prerequisites ?? {
				androidAvailable: false,
				iosAvailable: false,
				ffmpegAvailable: false,
			},
			revision: typeof candidate.revision === "number" ? candidate.revision : 0,
		};

		const bridgeChanged =
			Boolean(serviceState.bridgeWsUrl && serviceState.bridgeToken) &&
			(serviceState.bridgeWsUrl !== prevWsUrl ||
				serviceState.bridgeToken !== prevToken);

		if (bridgeChanged) {
			for (const slot of Object.values(slots)) {
				if (!slot.closed && !slot.ws) {
					slot.reconnecting = false;
					connectSlotWs(slot);
				}
			}
		}
	}

	async function rpc<T = any>(
		method: string,
		input: Record<string, any> = {}
	): Promise<T | null> {
		if (!Server.IsLive()) {
			return null;
		}

		const res = await Server.RpcAsync("device", method, input);

		if (!res.ok) {
			lastError = res.error ?? `RPC ${method} failed`;
			fire();

			return null;
		}

		lastError = "";

		return unwrapPayload<T>(res.json);
	}

	async function fetchState() {
		loading = true;
		fire();
		const st = await rpc<DeviceServiceState>("getState", {});
		loading = false;

		if (st) {
			applyServiceState(st);
		}

		fire();
	}

	function getSessionTabs(sessionId: string): DeviceTabEntry[] {
		let list = tabsBySession[sessionId];

		if (!list) {
			list = [];
			tabsBySession[sessionId] = list;
		}

		return list;
	}

	function ensureTabEntry(sessionId: string, instance: string): DeviceTabEntry {
		const list = getSessionTabs(sessionId);
		let entry = list.find((t) => t.instance === instance);

		if (!entry) {
			entry = { instance, target: null };
			list.push(entry);
		}

		return entry;
	}

	function openNewDeviceTab(
		sessionId?: string,
		target: { hostId: string; deviceId: string } | null = null
	) {
		const sid = sessionId || Sessions.Routed()?.id || "";
		const instance = `device-${++tabSeq}`;

		if (sid) {
			getSessionTabs(sid).push({ instance, target });
		}

		fire();
		Layout.OpenPanel(
			"device",
			sid ? { sessionId: sid, instance } : { instance }
		);
	}

	function clamp(value: number, min: number, max: number): number {
		if (max < min) {
			return min;
		}

		return Math.min(max, Math.max(min, value));
	}

	function isDeviceFloating(
		sessionId: string,
		hostId: string,
		deviceId: string
	): boolean {
		const f = floatingBySession[sessionId];

		return Boolean(f && f.hostId === hostId && f.deviceId === deviceId);
	}

	function floatDevice(
		sessionId: string,
		dev: { hostId: string; id: string; platform: DevicePlatform; name: string },
		opts?: { instance?: string; closePanel?: boolean }
	) {
		const prev = floatingBySession[sessionId];

		if (prev && (prev.hostId !== dev.hostId || prev.deviceId !== dev.id)) {
			closeSlot(`float:${sessionId}:${prev.hostId}:${prev.deviceId}`);
		}

		floatingBySession[sessionId] = {
			sessionId,
			hostId: dev.hostId,
			deviceId: dev.id,
			platform: dev.platform,
			name: dev.name,
			width: prev?.width ?? FLOAT_DEFAULT_WIDTH,
			right: prev?.right ?? FLOAT_EDGE_MARGIN,
			bottom: prev?.bottom ?? FLOAT_EDGE_MARGIN,
		};

		if (opts?.closePanel && opts.instance) {
			Layout.ClosePanel("device", { sessionId, instance: opts.instance });
		}

		fire();
	}

	function closeFloatingDevice(sessionId: string) {
		const f = floatingBySession[sessionId];

		if (!f) {
			return;
		}

		closeSlot(`float:${sessionId}:${f.hostId}:${f.deviceId}`);
		delete floatingBySession[sessionId];
		delete floatingControlsOpen[sessionId];

		if (floatDraggingSessionId === sessionId) {
			floatDraggingSessionId = null;
		}

		fire();
	}

	function dockFloatingDevice(sessionId: string) {
		const f = floatingBySession[sessionId];

		if (!f) {
			return;
		}

		closeSlot(`float:${sessionId}:${f.hostId}:${f.deviceId}`);
		delete floatingBySession[sessionId];
		delete floatingControlsOpen[sessionId];

		if (floatDraggingSessionId === sessionId) {
			floatDraggingSessionId = null;
		}

		const list = getSessionTabs(sessionId);

		const existing = list.find(
			(tab) =>
				tab.target?.hostId === f.hostId && tab.target?.deviceId === f.deviceId
		);

		const pickerTab = existing
			? undefined
			: list.find((tab) => tab.target === null);

		let instance: string;

		if (existing) {
			instance = existing.instance;
		} else if (pickerTab) {
			pickerTab.target = { hostId: f.hostId, deviceId: f.deviceId };
			instance = pickerTab.instance;
		} else {
			instance = `device-${++tabSeq}`;
			list.push({
				instance,
				target: { hostId: f.hostId, deviceId: f.deviceId },
			});
		}

		loadDeviceDetail(f.hostId, f.deviceId);
		fire();
		Layout.OpenPanel("device", { sessionId, instance, mode: "open" });
	}

	// ---- Native GPU Surface + Binary WebSocket Stream Lifecycle ----
	function sendBridge(
		slot: SurfaceStreamSlot,
		payload: Record<string, any>
	): void {
		if (!slot.ws || slot.ws.State() !== "open") {
			return;
		}

		slot.ws.Send(JSON.stringify(payload));
	}

	function connectSlotWs(slot: SurfaceStreamSlot): void {
		if (slot.closed) {
			return;
		}

		const baseUrl = serviceState?.bridgeWsUrl;
		const token = serviceState?.bridgeToken;

		if (!baseUrl || !token) {
			return;
		}

		slot.reconnecting = false;

		if (slot.ws) {
			try {
				slot.ws.Close(1000, "reconnect");
			} catch {
				// ignore
			}

			slot.ws = null;
		}

		const url =
			`${baseUrl}/stream/${encodeURIComponent(slot.hostId)}/${encodeURIComponent(slot.deviceId)}` +
			`?token=${encodeURIComponent(token)}`;

		const ws = WebSocketSvc.Connect(url);
		slot.ws = ws;
		slot.status = "connecting";
		slot.detail = "Connecting to device stream…";
		fire();

		ws.Message.Connect((msg) => {
			if (slot.closed || slot.ws !== ws) {
				return;
			}

			if (!msg.binary || !msg.bytes || msg.bytes.length === 0) {
				return;
			}

			const { bytes } = msg;
			const opcode = bytes[0];

			if (opcode === FRAME_OPCODE_STATUS) {
				try {
					const parsed = JSON.parse(decodeUtf8(bytes.subarray(1)));
					const prevStatus = slot.status;
					const prevInput = slot.inputReady;
					slot.status = parsed.state ?? slot.status;
					slot.detail = parsed.detail ?? "";
					slot.inputReady = Boolean(parsed.inputReady);
					slot.backend = parsed.backend ?? slot.backend;
					slot.fps = typeof parsed.fps === "number" ? parsed.fps : slot.fps;

					if (parsed.orientation) {
						slot.orientation = parsed.orientation;
					}

					if (prevStatus !== slot.status || prevInput !== slot.inputReady) {
						fire();
					}
				} catch {
					// ignore malformed status
				}

				return;
			}

			if (opcode === FRAME_OPCODE_JPEG && bytes.length > 6) {
				const w = (bytes[1] << 8) | bytes[2];
				const h = (bytes[3] << 8) | bytes[4];
				const jpeg = bytes.subarray(6);

				if (slot.decoding) {
					sendBridge(slot, { t: "ack" });

					return;
				}

				const needsResize =
					!slot.imageId ||
					(w > 0 && h > 0 && (slot.width !== w || slot.height !== h));

				slot.decoding = true;
				task.spawn(async () => {
					try {
						const targetImg = slot.imageId;
						let resized = false;

						if (needsResize) {
							const nextW = w > 0 ? w : 390;
							const nextH = h > 0 ? h : 844;
							const nextImg = Images.CreateSurface(nextW, nextH);

							if (nextImg) {
								const ok = await Images.UpdateEncodedAsync(nextImg, jpeg);

								if (ok && !slot.closed) {
									const prev = slot.imageId;
									slot.imageId = nextImg;
									slot.width = nextW;
									slot.height = nextH;

									if (prev) {
										Images.Release(prev);
									}

									resized = true;
								} else {
									Images.Release(nextImg);
								}
							}
						} else if (targetImg) {
							await Images.UpdateEncodedAsync(targetImg, jpeg);
						}

						if (!slot.closed && (resized || slot.status !== "streaming")) {
							slot.status = "streaming";
							slot.detail = "";
							fire();
						}
					} finally {
						slot.decoding = false;

						if (!slot.closed && slot.ws === ws) {
							sendBridge(slot, { t: "ack" });
						}
					}
				});
			}
		});

		ws.Closed.Connect(() => {
			if (slot.closed || slot.ws !== ws) {
				return;
			}

			slot.ws = null;
			slot.inputReady = false;
			slot.reconnecting = true;
			slot.status = "reconnecting";
			slot.detail = "Stream disconnected, reconnecting…";
			fire();
			task.delay(1.2, () => {
				if (slot.closed || slot.ws) {
					return;
				}

				task.spawn(async () => {
					const fresh = await rpc<DeviceServiceState>("getState", {});

					if (fresh) {
						applyServiceState(fresh);
					}

					slot.reconnecting = false;

					if (!slot.closed && !slot.ws) {
						connectSlotWs(slot);
					}
				});
			});
		});

		ws.Error.Connect((err) => {
			if (slot.closed || slot.ws !== ws) {
				return;
			}

			slot.detail = err.message || "WebSocket error";
			fire();
		});
	}

	function ensureSlot(
		slotKey: string,
		hostId: string,
		deviceId: string,
		platform: DevicePlatform
	): SurfaceStreamSlot {
		let slot = slots[slotKey];

		if (slot && !slot.closed) {
			if (
				!slot.ws &&
				!slot.reconnecting &&
				serviceState?.bridgeWsUrl &&
				serviceState?.bridgeToken
			) {
				connectSlotWs(slot);
			}

			return slot;
		}

		slot = {
			key: slotKey,
			hostId,
			deviceId,
			platform,
			imageId: Images.CreateSurface(390, 844),
			ws: null,
			status: "connecting",
			detail: "Connecting to device…",
			inputReady: false,
			backend: platform === "ios" ? "serve-sim" : "scrcpy",
			width: 390,
			height: 844,
			fps: 0,
			orientation: "portrait",
			pointerDown: false,
			lastPointerNx: 0.5,
			lastPointerNy: 0.5,
			decoding: false,
			reconnecting: false,
			closed: false,
		};
		slots[slotKey] = slot;
		connectSlotWs(slot);

		return slot;
	}

	function closeSlot(slotKey: string): void {
		const slot = slots[slotKey];

		if (!slot) {
			return;
		}

		slot.closed = true;
		delete slots[slotKey];

		if (slot.ws) {
			try {
				slot.ws.Close(1000, "panel closed");
			} catch {
				// ignore
			}

			slot.ws = null;
		}

		if (slot.imageId) {
			Images.Release(slot.imageId);
			slot.imageId = null;
		}
	}

	ctx.Disposing.Connect(() => {
		for (const key of Object.keys(slots)) {
			closeSlot(key);
		}
	});

	// ---- Server RPC Events ----
	Server.OnEvent("rpc.device.stateChanged").Connect((ev) => {
		if (ev.data) {
			applyServiceState(ev.data);
			fire();
		}
	});

	Server.OnEvent("rpc.device.sessionOpened").Connect((ev) => {
		const raw = ev.data;

		const sess: DeviceSession | null =
			raw && typeof raw === "object"
				? "data" in raw &&
					raw.data &&
					typeof raw.data === "object" &&
					!("deviceId" in raw)
					? raw.data
					: raw
				: null;

		if (!sess || !sess.deviceId) {
			return;
		}

		const list = getSessionTabs(sess.sessionId);

		const existing = list.find(
			(t) =>
				t.target?.hostId === sess.hostId && t.target?.deviceId === sess.deviceId
		);

		const pickerTab = existing
			? undefined
			: list.find((t) => t.target === null);

		let instance: string;

		if (existing) {
			instance = existing.instance;
		} else if (pickerTab) {
			pickerTab.target = { hostId: sess.hostId, deviceId: sess.deviceId };
			instance = pickerTab.instance;
		} else {
			instance = `device-${++tabSeq}`;
			list.push({
				instance,
				target: { hostId: sess.hostId, deviceId: sess.deviceId },
			});
		}

		if (sess.openedByAgent) {
			if (serviceState?.autoShowFloatingPreview) {
				floatDevice(
					sess.sessionId,
					{
						hostId: sess.hostId,
						id: sess.deviceId,
						platform: sess.platform,
						name: sess.name,
					},
					{ instance }
				);
			} else {
				Layout.OpenPanel("device", { sessionId: sess.sessionId, instance });
			}
		}

		fire();
	});

	Server.Connected.Connect((connected) => {
		if (connected) {
			task.spawn(async () => fetchState());
		}
	});

	if (Server.IsLive()) {
		task.spawn(async () => fetchState());
	}

	function loadDeviceDetail(hostId: string, deviceId: string) {
		const key = `${hostId}:${deviceId}`;
		detailDeviceKey = key;
		detailPending = true;
		detailError = "";
		fire();
		task.spawn(async () => {
			const res = await Server.RpcAsync("device", "getDetail", {
				hostId,
				deviceId,
			});

			if (detailDeviceKey !== key) {
				return;
			}

			detailPending = false;
			const detail = res.ok ? unwrapPayload<DeviceDetail>(res.json) : null;

			if (detail) {
				activeDetail = detail;

				if (detail.foregroundApp && !permAppEditor.Text()) {
					permAppEditor.SetText(detail.foregroundApp);
				}
			} else {
				detailError = res.error ?? "Failed to read device details";
			}

			fire();
		});
	}

	function refreshAccessibility(hostId: string, deviceId: string) {
		task.spawn(async () => {
			const res = await rpc<AccessibilitySnapshot>("getAccessibility", {
				hostId,
				deviceId,
			});

			if (res && axOverlay) {
				axSnapshot = res;
				fire();
			}
		});
	}

	function runDeviceAction(
		hostId: string,
		deviceId: string,
		action: Record<string, any>
	) {
		detailPending = true;
		detailError = "";
		fire();
		task.spawn(async () => {
			const res = await Server.RpcAsync("device", "performAction", {
				hostId,
				deviceId,
				action,
			});

			detailPending = false;
			const detail = res.ok ? unwrapPayload<DeviceDetail>(res.json) : null;

			if (detail) {
				activeDetail = detail;
			} else {
				detailError = res.error ?? "Action failed";
				Toast.Error(detailError);
			}

			fire();
		});
	}

	function saveScreenshot(hostId: string, deviceId: string) {
		if (screenshotPending) {
			return;
		}

		screenshotPending = true;
		fire();
		task.spawn(async () => {
			const res = await Server.RpcAsync("device", "takeScreenshot", {
				hostId,
				deviceId,
				saveToDisk: true,
			});

			screenshotPending = false;

			const shot = res.ok
				? unwrapPayload<{ savedPath?: string; width: number; height: number }>(
						res.json
					)
				: null;

			if (shot) {
				Toast.Success(
					shot.savedPath
						? `Saved screenshot (${shot.width}×${shot.height}) to ${shot.savedPath}`
						: `Captured screenshot (${shot.width}×${shot.height})`
				);
			} else {
				Toast.Error(res.error ?? "Failed to capture screenshot");
			}

			fire();
		});
	}

	function openDeviceInSession(
		sessionId: string,
		instance: string,
		hostId: string,
		deviceId: string
	) {
		task.spawn(async () => {
			const res = await rpc<{
				device: DeviceSummary;
				state: DeviceServiceState;
			}>("openDevice", {
				sessionId,
				hostId,
				deviceId,
				boot: true,
			});

			if (res && res.device) {
				if (res.state) {
					applyServiceState(res.state);
				}

				const entry = ensureTabEntry(sessionId, instance);
				entry.target = { hostId: res.device.hostId, deviceId: res.device.id };
				loadDeviceDetail(res.device.hostId, res.device.id);
				fire();
			} else if (lastError) {
				Toast.Error(lastError);
			}
		});
	}

	// ---- Interactive Native GPU Surface Renderer ----
	function renderInteractiveSurface(
		view: View,
		slot: SurfaceStreamSlot,
		devName: string,
		compactRadius?: number
	): UiNode {
		const compact = compactRadius !== undefined;

		const axShapes: CanvasOp[] =
			axOverlay && axSnapshot
				? axSnapshot.nodes.slice(0, 80).map((n) => ({
						kind: "rect" as const,
						rect: [n.frame.x, n.frame.y, n.frame.width, n.frame.height],
						stroke: "#3b82f6",
						strokeWidth: 2,
					}))
				: [];

		return ui.frame(
			{
				w: "full",
				h: "full",
				grow: 1,
				align: "center",
				justify: "center",
				fill: compact && slot.imageId ? undefined : "bg-base",
				pad: compact ? 0 : 8,
				radius: compact ? compactRadius : undefined,
			},
			[
				slot.imageId
					? ui.surface({
							key: `surface:${slot.key}`,
							image: slot.imageId,
							w: "full",
							h: "full",
							fit: compact ? "cover" : "contain",
							radius: compact ? compactRadius : 12,
							placeholder: "surface-1",
							focusable: true,
							cursor: "default",
							label: `${devName} interactive screen`,
							// NOTE: Pointer/scroll/key handlers NEVER call fire()!
							// They stream directly over WebSocket with zero UI re-renders.
							onPointerDown: view.Handler((ev: any) => {
								if (ev.button && ev.button !== "left") {
									return;
								}

								if (!ev.inside) {
									return;
								}

								slot.pointerDown = true;
								slot.lastPointerNx = ev.nx;
								slot.lastPointerNy = ev.ny;
								sendBridge(slot, {
									t: "touch",
									phase: "down",
									nx: ev.nx,
									ny: ev.ny,
									alt: Boolean(ev.alt),
								});
							}),
							onPointerMove: view.Handler((ev: any) => {
								if (!slot.pointerDown) {
									return;
								}

								if (typeof ev.buttons === "number" && (ev.buttons & 1) === 0) {
									slot.pointerDown = false;
									sendBridge(slot, {
										t: "touch",
										phase: "up",
										nx: slot.lastPointerNx,
										ny: slot.lastPointerNy,
									});

									return;
								}

								slot.lastPointerNx = ev.nx;
								slot.lastPointerNy = ev.ny;
								sendBridge(slot, {
									t: "touch",
									phase: "move",
									nx: ev.nx,
									ny: ev.ny,
									alt: Boolean(ev.alt),
								});
							}),
							onPointerUp: view.Handler((ev: any) => {
								if (!slot.pointerDown) {
									return;
								}

								slot.pointerDown = false;
								sendBridge(slot, {
									t: "touch",
									phase: "up",
									nx: ev.inside ? ev.nx : slot.lastPointerNx,
									ny: ev.inside ? ev.ny : slot.lastPointerNy,
									alt: Boolean(ev.alt),
								});
							}),
							onScroll: view.Handler((ev: any) => {
								if (!ev.inside) {
									return;
								}

								sendBridge(slot, {
									t: "scroll",
									nx: ev.nx,
									ny: ev.ny,
									dx: ev.dx ?? 0,
									dy: ev.dy ?? 0,
								});
							}),
							onKeyDown: view.Handler((ev: any) => {
								sendBridge(slot, {
									t: "key",
									phase: "down",
									key: String(ev.key ?? ""),
									text: typeof ev.text === "string" ? ev.text : undefined,
									shift: Boolean(ev.shift),
									ctrl: Boolean(ev.ctrl),
									alt: Boolean(ev.alt),
									meta: Boolean(ev.meta),
									mod: Boolean(ev.mod),
								});
							}),
							onKeyUp: view.Handler((ev: any) => {
								sendBridge(slot, {
									t: "key",
									phase: "up",
									key: String(ev.key ?? ""),
									shift: Boolean(ev.shift),
									ctrl: Boolean(ev.ctrl),
									alt: Boolean(ev.alt),
									meta: Boolean(ev.meta),
									mod: Boolean(ev.mod),
								});
							}),
						})
					: ui.text("Allocating GPU surface…", {
							size: 12,
							color: "text-weak",
						}),

				axOverlay && axSnapshot && axShapes.length > 0
					? ui.canvas({
							pin: { top: 8, left: 8, right: 8, bottom: 8 },
							viewBox: [axSnapshot.width, axSnapshot.height],
							shapes: axShapes,
						})
					: null,

				slot.status === "streaming"
					? null
					: ui.frame(
							{
								pin: { bottom: 16, left: 16, right: 16 },
								direction: "row",
								px: 12,
								py: 8,
								radius: 8,
								fill: "surface-1",
								border: "border-weak",
								borderWidth: 1,
								align: "center",
								justify: "between",
								gap: 8,
							},
							[
								ui.text(slot.detail || `Status: ${slot.status}`, {
									size: 11,
									color:
										slot.status === "error" ? "status-danger" : "text-weak",
								}),
								ui.button({
									text: "Reconnect",
									size: "small",
									onPress: view.Handler(() => {
										connectSlotWs(slot);
									}),
								}),
							]
						),
			]
		);
	}

	async function stopDevice(hostId: string, deviceId: string) {
		const key = `${hostId}::${deviceId}`;

		if (stoppingDeviceKeys[key]) {
			return;
		}

		stoppingDeviceKeys[key] = true;
		fire();

		try {
			const next = await rpc<DeviceServiceState>("shutdownDevice", {
				hostId,
				deviceId,
			});

			if (next) {
				applyServiceState(next);
			}
		} finally {
			delete stoppingDeviceKeys[key];
			fire();
		}
	}

	async function stopAllVirtualDevices() {
		if (stoppingAll) {
			return;
		}

		stoppingAll = true;
		fire();

		try {
			const next = await rpc<DeviceServiceState>("stopAllDevices", {});

			if (next) {
				applyServiceState(next);
			}
		} finally {
			stoppingAll = false;
			fire();
		}
	}

	// ---- Device Picker ----
	function renderPicker(
		view: View,
		sessionId: string,
		instance: string
	): UiNode {
		const st = serviceState;
		const devices = st?.devices ?? [];
		const booting = st?.bootingDevices ?? [];

		const sortDevices = (list: DeviceSummary[]) =>
			[...list].sort((a, b) => {
				if (a.booted !== b.booted) {
					return a.booted ? -1 : 1;
				}

				return a.name.localeCompare(b.name);
			});

		const iosList = sortDevices(devices.filter((d) => d.platform === "ios"));

		const androidList = sortDevices(
			devices.filter((d) => d.platform === "android")
		);

		const hasBootedVirtual = devices.some((d) => d.booted && !d.physical);

		const renderGroup = (title: string, list: DeviceSummary[]): UiNode[] => {
			if (list.length === 0) {
				return [];
			}

			return [
				ui.text(title, { size: 11, weight: "semibold", color: "text-weak" }),
				...list.map((dev) => {
					const isBooting = booting.some(
						(b) => b.hostId === dev.hostId && b.deviceId === dev.id
					);

					const isStopping =
						!dev.physical &&
						(stoppingAll ||
							Boolean(stoppingDeviceKeys[`${dev.hostId}::${dev.id}`]));

					const isFloating = isDeviceFloating(sessionId, dev.hostId, dev.id);

					return ui.frame(
						{
							direction: "row",
							w: "full",
							px: 10,
							py: 8,
							align: "center",
							justify: "between",
							fill: "surface-1",
							border: "border-weak",
							borderWidth: 1,
							radius: 8,
							gap: 8,
						},
						[
							ui.col({ gap: 2, grow: 1, shrink: true }, [
								ui.row({ gap: 6, align: "center" }, [
									ui.text(dev.name, { size: 12, weight: "medium" }),
									dev.physical
										? ui.badge({ text: "Physical", variant: "neutral" })
										: null,
								]),
								ui.row({ gap: 6, align: "center" }, [
									ui.text(dev.version, { size: 11, color: "text-weak" }),
									ui.badge({
										text: isStopping
											? "Stopping…"
											: isBooting
												? "Starting…"
												: dev.physical
													? dev.booted
														? "Connected"
														: "Offline"
													: dev.booted
														? "Running"
														: "Stopped",
										variant: isStopping
											? "neutral"
											: dev.booted
												? "success"
												: "neutral",
									}),
								]),
							]),
							ui.row({ gap: 6, align: "center" }, [
								dev.booted
									? ui.iconButton({
											icon: "square-arrow-top-right",
											size: "small",
											variant: isFloating ? "neutral" : "ghost",
											pressed: isFloating,
											label: isFloating
												? "Close floating panel"
												: "Float device",
											help: isFloating
												? "Close floating panel"
												: "Float device",
											disabled: isStopping,
											onPress: view.Handler(() => {
												if (isFloating) {
													closeFloatingDevice(sessionId);
												} else {
													floatDevice(sessionId, dev, {
														instance,
														closePanel: true,
													});
												}
											}),
										})
									: null,
								dev.booted && !dev.physical
									? ui.button({
											text: "Stop",
											size: "small",
											variant: "ghost",
											loading: isStopping,
											disabled: isStopping,
											onPress: view.Handler(() => {
												task.spawn(async () => stopDevice(dev.hostId, dev.id));
											}),
										})
									: null,
								ui.button({
									text: dev.booted ? "Open" : "Start",
									size: "small",
									variant: dev.booted ? "primary" : undefined,
									loading: isBooting,
									disabled: isBooting || isStopping,
									onPress: view.Handler(() => {
										openDeviceInSession(
											sessionId,
											instance,
											dev.hostId,
											dev.id
										);
									}),
								}),
							]),
						]
					);
				}),
			];
		};

		return ui.col({ w: "full", h: "full", pad: 12, gap: 10, fill: "bg-base" }, [
			ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
				ui.row({ gap: 6, align: "center" }, [
					ui.text("Devices", { size: 13, weight: "semibold" }),
					ui.badge({
						text: st?.hostStatus ?? "idle",
						variant:
							st?.hostStatus === "ready"
								? "success"
								: st?.hostStatus === "failed"
									? "danger"
									: "neutral",
					}),
				]),
				ui.row({ gap: 4, align: "center" }, [
					ui.button({
						text: "Refresh",
						icon: "refresh",
						size: "small",
						variant: "ghost",
						loading,
						onPress: view.Handler(() => {
							task.spawn(async () => {
								const next = await rpc<DeviceServiceState>(
									"refreshDevices",
									{}
								);

								if (next) {
									applyServiceState(next);
								}

								fire();
							});
						}),
					}),
					hasBootedVirtual
						? ui.button({
								text: "Stop all",
								size: "small",
								variant: "ghost",
								loading: stoppingAll,
								disabled: stoppingAll,
								onPress: view.Handler(() => {
									task.spawn(async () => stopAllVirtualDevices());
								}),
							})
						: null,
					ui.iconButton({
						icon: "settings-gear",
						size: "small",
						variant: "ghost",
						label: "Device settings",
						help: "Device settings",
						onPress: view.Handler(() => {
							Layout.OpenSettings("devices");
						}),
					}),
				]),
			]),

			lastError
				? ui.frame(
						{
							direction: "row",
							w: "full",
							px: 10,
							py: 8,
							fill: "surface-1",
							border: "status-danger",
							borderWidth: 1,
							radius: 6,
						},
						[ui.text(lastError, { size: 11, color: "status-danger" })]
					)
				: null,

			ui.col(
				{ w: "full", grow: 1, gap: 8, scrollY: true },
				devices.length === 0
					? [
							ui.col({ w: "full", pad: 20, gap: 8, align: "center" }, [
								ui.text("No simulators or emulators found", {
									size: 13,
									weight: "medium",
								}),
								ui.text(
									"Connect an Android phone via ADB, create an Android Virtual Device in Android Studio, or install Xcode Simulators on macOS.",
									{ size: 11, color: "text-weak" }
								),
							]),
						]
					: [
							...renderGroup("iOS Simulators", iosList),
							...renderGroup(
								androidList.some((d) => d.physical)
									? "Android Devices & Emulators"
									: "Android Emulators",
								androidList
							),
						]
			),
		]);
	}

	// ---- Tools Drawer ----
	function renderToolsDrawer(view: View, dev: DeviceSummary): UiNode {
		const d = activeDetail;

		const perms =
			dev.platform === "ios" ? IOS_PERMISSIONS : ANDROID_PERMISSIONS;

		return ui.frame(
			{
				direction: "col",
				w: 248,
				h: "full",
				fill: "surface-1",
				border: "border-weak",
				borderWidth: 1,
				borderSides: [0, 0, 0, 1],
			},
			[
				ui.row(
					{ w: "full", px: 10, py: 8, align: "center", justify: "between" },
					[
						ui.row({ gap: 6, align: "center" }, [
							ui.text("Tools", { size: 12, weight: "semibold" }),
							detailPending
								? ui.badge({ text: "…", variant: "neutral" })
								: null,
						]),
						ui.row({ gap: 4, align: "center" }, [
							ui.iconButton({
								icon: "refresh",
								size: "small",
								variant: "ghost",
								label: "Refresh device state",
								help: "Refresh device state",
								disabled: detailPending,
								onPress: view.Handler(() => {
									loadDeviceDetail(dev.hostId, dev.id);
								}),
							}),
							ui.iconButton({
								icon: "close",
								size: "small",
								variant: "ghost",
								label: "Close tools",
								help: "Close tools",
								onPress: view.Handler(() => {
									toolsOpen = false;
									fire();
								}),
							}),
						]),
					]
				),
				ui.divider(),
				ui.col({ w: "full", grow: 1, pad: 10, gap: 12, scrollY: true }, [
					detailError
						? ui.text(detailError, { size: 11, color: "status-danger" })
						: null,

					ui.col({ gap: 6 }, [
						ui.text("App", {
							size: 11,
							weight: "semibold",
							color: "text-weak",
						}),
						ui.text(`Foreground: ${d?.foregroundApp || "—"}`, { size: 11 }),
						ui.row({ gap: 6 }, [
							ui.button({
								text: "Terminate",
								size: "small",
								disabled: !d?.foregroundApp || detailPending,
								onPress: view.Handler(() => {
									if (d?.foregroundApp) {
										runDeviceAction(dev.hostId, dev.id, {
											type: "terminateApp",
											appId: d.foregroundApp,
										});
									}
								}),
							}),
							ui.button({
								text: "Relaunch",
								size: "small",
								disabled: !d?.foregroundApp || detailPending,
								onPress: view.Handler(() => {
									if (d?.foregroundApp) {
										runDeviceAction(dev.hostId, dev.id, {
											type: "relaunchApp",
											appId: d.foregroundApp,
										});
									}
								}),
							}),
						]),
						ui.row({ gap: 4, align: "center" }, [
							ui.field({
								editor: urlEditor,
								placeholder: "https://… or myapp://",
								grow: 1,
							}),
							ui.button({
								text: "Open",
								size: "small",
								onPress: view.Handler(() => {
									const u = urlEditor.Text().trim();

									if (u) {
										runDeviceAction(dev.hostId, dev.id, {
											type: "openUrl",
											url: u,
										});
									}
								}),
							}),
						]),
						ui.row({ gap: 4, align: "center" }, [
							ui.field({
								editor: launchEditor,
								placeholder:
									dev.platform === "ios" ? "Bundle ID" : "Package name",
								grow: 1,
							}),
							ui.button({
								text: "Launch",
								size: "small",
								onPress: view.Handler(() => {
									const id = launchEditor.Text().trim();

									if (id) {
										runDeviceAction(dev.hostId, dev.id, {
											type: "launchApp",
											appId: id,
										});
									}
								}),
							}),
						]),
					]),

					ui.divider(),

					ui.col({ gap: 8 }, [
						ui.text("Appearance & Network", {
							size: 11,
							weight: "semibold",
							color: "text-weak",
						}),
						ui.row({ align: "center", justify: "between" }, [
							ui.text("Appearance", { size: 11 }),
							ui.select({
								value: d?.appearance ?? "light",
								options: [
									{ value: "light", label: "Light" },
									{ value: "dark", label: "Dark" },
								],
								onChange: view.Handler((ev) => {
									if (ev.value === "light" || ev.value === "dark") {
										runDeviceAction(dev.hostId, dev.id, {
											type: "setAppearance",
											value: ev.value,
										});
									}
								}),
							}),
						]),
						dev.platform === "android"
							? ui.row({ align: "center", justify: "between" }, [
									ui.text("Network (Wi-Fi + Data)", { size: 11 }),
									ui.switch({
										checked: d?.networkEnabled ?? true,
										onChange: view.Handler((ev) => {
											runDeviceAction(dev.hostId, dev.id, {
												type: "setNetwork",
												value: Boolean(ev.checked),
											});
										}),
									}),
								])
							: null,
					]),

					ui.divider(),

					ui.col({ gap: 6 }, [
						ui.text("Accessibility Overlay", {
							size: 11,
							weight: "semibold",
							color: "text-weak",
						}),
						ui.row({ align: "center", justify: "between" }, [
							ui.text("Show element bounds", { size: 11 }),
							ui.switch({
								checked: axOverlay,
								onChange: view.Handler((ev) => {
									axOverlay = Boolean(ev.checked);

									if (axOverlay) {
										refreshAccessibility(dev.hostId, dev.id);
									} else {
										axSnapshot = null;
									}

									fire();
								}),
							}),
						]),
					]),

					ui.divider(),

					ui.col({ gap: 6 }, [
						ui.text("Location", {
							size: 11,
							weight: "semibold",
							color: "text-weak",
						}),
						ui.row({ gap: 4 }, [
							ui.field({ editor: latEditor, placeholder: "Lat", grow: 1 }),
							ui.field({ editor: lngEditor, placeholder: "Lng", grow: 1 }),
						]),
						ui.row(
							{ gap: 4, wrap: true },
							LOCATION_PRESETS.map((p) =>
								ui.button({
									text: p.label,
									size: "small",
									variant: "ghost",
									onPress: view.Handler(() => {
										latEditor.SetText(String(p.lat));
										lngEditor.SetText(String(p.lng));
										runDeviceAction(dev.hostId, dev.id, {
											type: "setLocation",
											latitude: p.lat,
											longitude: p.lng,
										});
									}),
								})
							)
						),
					]),

					ui.divider(),

					ui.col({ gap: 6 }, [
						ui.text("Permissions", {
							size: 11,
							weight: "semibold",
							color: "text-weak",
						}),
						ui.field({
							editor: permAppEditor,
							placeholder: d?.foregroundApp || "App ID",
							w: "full",
						}),
						ui.select({
							value: selectedPermission,
							options: perms.map((p) => ({ value: p, label: p })),
							onChange: view.Handler((ev) => {
								if (ev.value) {
									selectedPermission = ev.value;
									fire();
								}
							}),
						}),
						ui.row({ gap: 4 }, [
							ui.button({
								text: "Grant",
								size: "small",
								onPress: view.Handler(() => {
									const appId = permAppEditor.Text().trim() || d?.foregroundApp;

									if (appId) {
										runDeviceAction(dev.hostId, dev.id, {
											type: "setPermission",
											appId,
											permission: selectedPermission,
											action: "grant",
										});
									}
								}),
							}),
							ui.button({
								text: "Revoke",
								size: "small",
								variant: "ghost",
								onPress: view.Handler(() => {
									const appId = permAppEditor.Text().trim() || d?.foregroundApp;

									if (appId) {
										runDeviceAction(dev.hostId, dev.id, {
											type: "setPermission",
											appId,
											permission: selectedPermission,
											action: "revoke",
										});
									}
								}),
							}),
						]),
					]),

					dev.platform === "ios"
						? ui.col({ gap: 6 }, [
								ui.divider(),
								ui.text("Push notification", {
									size: 11,
									weight: "semibold",
									color: "text-weak",
								}),
								ui.row({ gap: 4 }, [
									ui.field({
										editor: pushEditor,
										placeholder: "Alert text",
										grow: 1,
									}),
									ui.button({
										text: "Send",
										size: "small",
										disabled: !d?.foregroundApp,
										onPress: view.Handler(() => {
											const alert = pushEditor.Text().trim();

											if (alert && d?.foregroundApp) {
												runDeviceAction(dev.hostId, dev.id, {
													type: "sendPush",
													appId: d.foregroundApp,
													alert,
												});
											}
										}),
									}),
								]),
							])
						: null,
				]),
			]
		);
	}

	// ---- Active Device Workspace ----
	function renderWorkspace(
		view: View,
		sessionId: string,
		instance: string,
		dev: DeviceSummary
	): UiNode {
		const slotKey = `panel:${sessionId}:${instance}:${dev.hostId}:${dev.id}`;
		const slot = ensureSlot(slotKey, dev.hostId, dev.id, dev.platform);

		if (detailDeviceKey !== `${dev.hostId}:${dev.id}` && !detailPending) {
			loadDeviceDetail(dev.hostId, dev.id);
		}

		const isDark = activeDetail?.appearance === "dark";
		const isFloating = isDeviceFloating(sessionId, dev.hostId, dev.id);

		return ui.col({ w: "full", h: "full", fill: "bg-base" }, [
			// Header
			ui.frame(
				{
					direction: "row",
					w: "full",
					px: 10,
					py: 6,
					align: "center",
					justify: "between",
					fill: "surface-1",
					border: "border-weak",
					borderWidth: 1,
					borderSides: [0, 0, 1, 0],
				},
				[
					ui.row({ gap: 6, align: "center" }, [
						ui.iconButton({
							icon: "arrow-left",
							size: "small",
							variant: "ghost",
							label: "Back to device picker",
							help: "Back to device picker",
							onPress: view.Handler(() => {
								closeSlot(slotKey);
								const entry = ensureTabEntry(sessionId, instance);
								entry.target = null;
								fire();
							}),
						}),
						ui.text(dev.name, { size: 12, weight: "semibold" }),
						ui.text(dev.version, { size: 11, color: "text-weak" }),
						ui.badge({
							text:
								slot.status === "streaming"
									? `Live · ${slot.backend}`
									: slot.status,
							variant: slot.status === "streaming" ? "success" : "neutral",
						}),
					]),
					ui.row({ gap: 4, align: "center" }, [
						ui.button({
							text: "Reconnect",
							icon: "refresh",
							size: "small",
							variant: "ghost",
							onPress: view.Handler(() => {
								connectSlotWs(slot);
							}),
						}),
					]),
				]
			),

			// Main Body: Native GPU Surface + Controls Rail + Optional Tools Drawer
			ui.row({ w: "full", grow: 1 }, [
				renderInteractiveSurface(view, slot, dev.name),

				// Right-side Controls Rail
				ui.frame(
					{
						direction: "col",
						w: 40,
						h: "full",
						py: 8,
						px: 4,
						gap: 4,
						align: "center",
						fill: "surface-1",
						border: "border-weak",
						borderWidth: 1,
						borderSides: [0, 0, 0, 1],
					},
					[
						ui.iconButton({
							icon: "home",
							size: "small",
							variant: "ghost",
							label: "Home",
							help: "Home (double-tap for App Switcher)",
							helpSide: "left",
							disabled: !slot.inputReady,
							onPress: view.Handler(() => {
								const now = Date.now();
								const isDouble = now - lastHomeAt <= 400;
								lastHomeAt = isDouble ? 0 : now;
								sendBridge(slot, {
									t: "button",
									name: isDouble ? "app_switcher" : "home",
								});
							}),
						}),
						dev.platform === "android"
							? ui.iconButton({
									icon: "chevron-left",
									size: "small",
									variant: "ghost",
									label: "Back",
									help: "Back",
									helpSide: "left",
									disabled: !slot.inputReady,
									onPress: view.Handler(() => {
										sendBridge(slot, { t: "button", name: "back" });
									}),
								})
							: null,
						dev.platform === "android"
							? ui.iconButton({
									icon: "recents",
									size: "small",
									variant: "ghost",
									label: "Recents",
									help: "Recents",
									helpSide: "left",
									disabled: !slot.inputReady,
									onPress: view.Handler(() => {
										sendBridge(slot, { t: "button", name: "recents" });
									}),
								})
							: null,
						ui.divider({ w: 20, my: 2 }),
						ui.iconButton({
							icon: "outline-rotate-clockwise",
							size: "small",
							variant: "ghost",
							label: "Rotate device",
							help: "Rotate device",
							helpSide: "left",
							onPress: view.Handler(() => {
								sendBridge(slot, { t: "rotate" });
							}),
						}),
						ui.iconButton({
							icon: isDark ? "sun" : "moon",
							size: "small",
							variant: "ghost",
							label: isDark
								? "Switch to light appearance"
								: "Switch to dark appearance",
							help: isDark
								? "Switch to Light appearance"
								: "Switch to Dark appearance",
							helpSide: "left",
							onPress: view.Handler(() => {
								runDeviceAction(dev.hostId, dev.id, {
									type: "setAppearance",
									value: isDark ? "light" : "dark",
								});
							}),
						}),
						screenshotPending
							? ui.box({ w: 24, h: 24, align: "center", justify: "center" }, [
									ui.loader({ size: 14, label: "Saving screenshot" }),
								])
							: ui.iconButton({
									icon: "camera",
									size: "small",
									variant: "ghost",
									label: "Save PNG screenshot",
									help: "Save PNG screenshot",
									helpSide: "left",
									onPress: view.Handler(() => {
										saveScreenshot(dev.hostId, dev.id);
									}),
								}),
						ui.iconButton({
							icon: "sliders",
							size: "small",
							variant: toolsOpen ? "neutral" : "ghost",
							pressed: toolsOpen,
							label: "Device tools",
							help: "Device tools",
							helpSide: "left",
							onPress: view.Handler(() => {
								toolsOpen = !toolsOpen;

								if (toolsOpen) {
									loadDeviceDetail(dev.hostId, dev.id);
								}

								fire();
							}),
						}),
						ui.iconButton({
							icon: "square-arrow-top-right",
							size: "small",
							variant: isFloating ? "neutral" : "ghost",
							pressed: isFloating,
							label: isFloating ? "Dock device back to panel" : "Float device",
							help: isFloating ? "Dock device back to panel" : "Float device",
							helpSide: "left",
							onPress: view.Handler(() => {
								if (isFloating) {
									dockFloatingDevice(sessionId);
								} else {
									floatDevice(sessionId, dev, { instance, closePanel: true });
								}
							}),
						}),
						ui.spacer({ grow: 1 }),
						ui.iconButton({
							key: "device-more-actions",
							icon: "outline-dots",
							size: "small",
							variant: "ghost",
							label: "More actions",
							help: "More actions",
							helpSide: "left",
							menuTrigger: true,
							onPress: view.Handler(() => {
								task.spawn(async () => {
									const picked = await Menu.OpenAsync({
										anchorKey: "device-more-actions",
										side: "left",
										align: "end",
										items: [
											{
												id: "float",
												title: isFloating
													? "Dock device back to panel"
													: "Float device over chat",
												icon: "square-arrow-top-right",
											},
											{
												id: "close-panel",
												title: "Close device panel",
												icon: "close",
											},
											...(dev.physical
												? []
												: [
														{
															id: "power-off",
															title: "Power off device",
															icon: "stop",
															danger: true,
														},
													]),
										],
									});

									if (picked === "float") {
										if (isFloating) {
											dockFloatingDevice(sessionId);
										} else {
											floatDevice(sessionId, dev, {
												instance,
												closePanel: true,
											});
										}
									} else if (picked === "close-panel") {
										Layout.ClosePanel("device", { sessionId, instance });
									} else if (picked === "power-off") {
										closeSlot(slotKey);
										const entry = ensureTabEntry(sessionId, instance);
										entry.target = null;
										fire();
										await stopDevice(dev.hostId, dev.id);
									}
								});
							}),
						}),
					]
				),

				toolsOpen ? renderToolsDrawer(view, dev) : null,
			]),
		]);
	}

	// ---- Register Side Panel ----
	ctx.AddPanel({
		id: "device",
		title: "Device",
		icon: "smartphone",
		launcher: false,
		transient: true,
		wide: true,
		width: 460,
		list: (sessionId, open) => {
			const list = getSessionTabs(sessionId);

			for (const inst of open) {
				if (!list.some((t) => t.instance === inst)) {
					list.push({ instance: inst, target: null });
				}
			}

			const st = serviceState;

			return list.map((t) => {
				const dev = t.target
					? st?.devices.find(
							(d) =>
								d.hostId === t.target!.hostId && d.id === t.target!.deviceId
						)
					: undefined;

				return {
					instance: t.instance,
					title: dev?.name ?? "Device",
					icon: "smartphone" as const,
				};
			});
		},
		onClose: (props) => {
			const inst = props.instance ?? "default";
			const list = tabsBySession[props.sessionId];

			if (list) {
				const idx = list.findIndex((t) => t.instance === inst);

				if (idx !== -1) {
					const removed = list.splice(idx, 1)[0];

					if (removed?.target) {
						closeSlot(
							`panel:${props.sessionId}:${inst}:${removed.target.hostId}:${removed.target.deviceId}`
						);
					}
				}
			}

			fire();
		},
		render: (view, props) => {
			const live = Server.IsLive();
			const st = serviceState;
			const inst = props.instance ?? "default";
			const entry = ensureTabEntry(props.sessionId, inst);
			const { target } = entry;
			const version = `${props.sessionId}:${inst}:${live}:${changed.Version()}:${st?.revision ?? 0}:${target?.deviceId ?? "picker"}:${toolsOpen}:${axOverlay}`;

			return view.Memo(`device-panel-${inst}`, version, () => {
				if (!live) {
					return ui.col(
						{
							w: "full",
							h: "full",
							pad: 20,
							align: "center",
							justify: "center",
						},
						[
							ui.text("Connect to an OpenCode server to use Devices.", {
								size: 12,
								color: "text-weak",
							}),
						]
					);
				}

				if (!st) {
					return ui.col(
						{
							w: "full",
							h: "full",
							pad: 20,
							align: "center",
							justify: "center",
						},
						[
							ui.text("Loading device service…", {
								size: 12,
								color: "text-weak",
							}),
						]
					);
				}

				if (target) {
					const dev = st.devices.find(
						(d) => d.hostId === target.hostId && d.id === target.deviceId
					);

					if (dev && dev.booted) {
						return renderWorkspace(view, props.sessionId, inst, dev);
					}
				}

				return renderPicker(view, props.sessionId, inst);
			});
		},
	});

	// ---- Register In-Session Floating Overlay ----
	function makeResizeHandler(
		view: View,
		f: FloatingOverlayState,
		dirX: -1 | 0 | 1,
		dirY: -1 | 0 | 1,
		w: number,
		h: number,
		right: number,
		bottom: number,
		winW: number,
		winH: number,
		aspectRatio: number,
		minW: number
	): UiHandler {
		return view.Handler((ev) => {
			if (ev.phase === "down") {
				floatDragStart = { width: w, height: h, right, bottom };

				return;
			}

			if (!floatDragStart) {
				return;
			}

			if (ev.cancelled) {
				f.width = floatDragStart.width;
				f.right = floatDragStart.right;
				f.bottom = floatDragStart.bottom;
				floatDragStart = null;
				fire();

				return;
			}

			const dx = ev.dx ?? 0;
			const dy = ev.dy ?? 0;

			let desiredW = floatDragStart.width;

			if (dirX !== 0 && dirY === 0) {
				desiredW = floatDragStart.width + dirX * dx;
			} else if (dirY !== 0 && dirX === 0) {
				desiredW = (floatDragStart.height + dirY * dy) * aspectRatio;
			} else if (dirX !== 0 && dirY !== 0) {
				const startW = floatDragStart.width;
				const startH = floatDragStart.height;
				const diagSq = startW * startW + startH * startH;

				const scaleDelta =
					diagSq > 0 ? (dirX * startW * dx + dirY * startH * dy) / diagSq : 0;

				desiredW = startW * (1 + scaleDelta);
			}

			const availW =
				dirX === 1
					? floatDragStart.width + (floatDragStart.right - FLOAT_EDGE_MARGIN)
					: winW - floatDragStart.right - FLOAT_EDGE_MARGIN;

			const availH =
				dirY === 1
					? floatDragStart.height + (floatDragStart.bottom - FLOAT_EDGE_MARGIN)
					: winH -
						floatDragStart.bottom -
						FLOAT_EDGE_MARGIN -
						FLOAT_HEADER_HEIGHT;

			const dragMaxW = Math.max(minW, Math.min(availW, availH * aspectRatio));
			const nextW = clamp(desiredW, minW, dragMaxW);
			const nextH = nextW / aspectRatio;

			f.width = nextW;
			f.right =
				dirX === 1
					? floatDragStart.right - (nextW - floatDragStart.width)
					: floatDragStart.right;
			f.bottom =
				dirY === 1
					? floatDragStart.bottom - (nextH - floatDragStart.height)
					: floatDragStart.bottom;

			if (ev.phase === "up") {
				floatDragStart = null;
			}

			fire();
		});
	}

	function renderFloatingResizeHandles(
		view: View,
		sessionId: string,
		f: FloatingOverlayState,
		w: number,
		h: number,
		right: number,
		bottom: number,
		winW: number,
		winH: number,
		aspectRatio: number,
		minW: number
	): UiNode[] {
		const edge = 6;
		const corner = 14;

		const handle = (dirX: -1 | 0 | 1, dirY: -1 | 0 | 1) =>
			makeResizeHandler(
				view,
				f,
				dirX,
				dirY,
				w,
				h,
				right,
				bottom,
				winW,
				winH,
				aspectRatio,
				minW
			);

		return [
			// Edges
			ui.box({
				key: `float-resize-n:${sessionId}`,
				pin: { top: 0, left: corner, right: corner },
				h: edge,
				cursor: "ns-resize",
				onDrag: handle(0, -1),
			}),
			ui.box({
				key: `float-resize-s:${sessionId}`,
				pin: { bottom: 0, left: corner, right: corner },
				h: edge,
				cursor: "ns-resize",
				onDrag: handle(0, 1),
			}),
			ui.box({
				key: `float-resize-w:${sessionId}`,
				pin: { top: corner, bottom: corner, left: 0 },
				w: edge,
				cursor: "ew-resize",
				onDrag: handle(-1, 0),
			}),
			ui.box({
				key: `float-resize-e:${sessionId}`,
				pin: { top: corner, bottom: corner, right: 0 },
				w: edge,
				cursor: "ew-resize",
				onDrag: handle(1, 0),
			}),
			// Corners
			ui.box({
				key: `float-resize-nw:${sessionId}`,
				pin: { top: 0, left: 0 },
				w: corner,
				h: corner,
				cursor: "nwse-resize",
				onDrag: handle(-1, -1),
			}),
			ui.box({
				key: `float-resize-ne:${sessionId}`,
				pin: { top: 0, right: 0 },
				w: corner,
				h: corner,
				cursor: "nesw-resize",
				onDrag: handle(1, -1),
			}),
			ui.box({
				key: `float-resize-sw:${sessionId}`,
				pin: { bottom: 0, left: 0 },
				w: corner,
				h: corner,
				cursor: "nesw-resize",
				onDrag: handle(-1, 1),
			}),
			ui.box({
				key: `float-resize-se:${sessionId}`,
				pin: { bottom: 0, right: 0 },
				w: corner,
				h: corner,
				cursor: "nwse-resize",
				onDrag: handle(1, 1),
			}),
		];
	}

	ctx.AddSlot({
		id: "floating-device-overlay",
		at: "window.overlay",
		order: 20,
		render: (view, props) => {
			const sid = props.sessionId;

			if (!sid) {
				return null;
			}

			const f = floatingBySession[sid];

			if (!f) {
				return null;
			}

			if (serviceState) {
				const dev = serviceState.devices.find(
					(d) => d.hostId === f.hostId && d.id === f.deviceId
				);

				if (!dev || !dev.booted) {
					closeSlot(`float:${sid}:${f.hostId}:${f.deviceId}`);
					delete floatingBySession[sid];

					return null;
				}
			}

			const slotKey = `float:${sid}:${f.hostId}:${f.deviceId}`;
			const slot = ensureSlot(slotKey, f.hostId, f.deviceId, f.platform);

			const winW = props.width && props.width > 0 ? props.width : 1200;
			const winH = props.height && props.height > 0 ? props.height : 800;

			const aspectRatio =
				slot.width > 0 && slot.height > 0
					? slot.width / slot.height
					: 390 / 844;

			const maxAvailW = Math.max(FLOAT_MIN_SIDE, winW - FLOAT_EDGE_MARGIN * 2);

			const maxAvailH = Math.max(
				FLOAT_MIN_SIDE,
				winH - FLOAT_EDGE_MARGIN * 2 - FLOAT_HEADER_HEIGHT
			);

			const minW = Math.max(FLOAT_MIN_SIDE, FLOAT_MIN_SIDE * aspectRatio);
			const maxW = Math.max(minW, Math.min(maxAvailW, maxAvailH * aspectRatio));
			const w = clamp(f.width, minW, maxW);
			const h = w / aspectRatio;

			const right = clamp(
				f.right,
				FLOAT_EDGE_MARGIN,
				Math.max(FLOAT_EDGE_MARGIN, winW - w - FLOAT_EDGE_MARGIN)
			);

			const bottom = clamp(
				f.bottom,
				FLOAT_EDGE_MARGIN,
				Math.max(
					FLOAT_EDGE_MARGIN,
					winH - h - FLOAT_EDGE_MARGIN - FLOAT_HEADER_HEIGHT
				)
			);

			const cornerRadius = clamp(Math.round(Math.min(w, h) * 0.08), 12, 28);

			const controlsOpen =
				Boolean(floatingControlsOpen[sid]) || floatDraggingSessionId === sid;

			const version = `${changed.Version()}:${sid}:${f.deviceId}:${slot.width}x${slot.height}:${Math.round(w)}:${Math.round(h)}:${Math.round(right)}:${Math.round(bottom)}:${Math.round(winW)}:${Math.round(winH)}:${slot.status}:${slot.inputReady}:${controlsOpen}`;

			return view.Memo(`floating-device-${sid}`, version, () =>
				ui.frame(
					{
						key: `floating-card-wrap:${sid}`,
						pin: { right, bottom },
						w,
						direction: "col",
						justify: "end",
						enter: "fade scale",
						exit: "fade scale",
						onHover: view.Handler((ev) => {
							const next = Boolean(ev.entered);

							if (Boolean(floatingControlsOpen[sid]) !== next) {
								floatingControlsOpen[sid] = next;
								fire();
							}
						}),
					},
					[
						// Framed header card that smoothly reveals above the device screen on hover
						controlsOpen
							? ui.frame(
									{
										key: `floating-header:${sid}`,
										w: "full",
										h: FLOAT_HEADER_HEIGHT + cornerRadius,
										mb: -cornerRadius,
										pb: cornerRadius,
										px: 8,
										pt: 2,
										direction: "row",
										gap: 4,
										align: "center",
										justify: "between",
										fill: "surface-1",
										border: "border-weak",
										borderWidth: 1,
										corners: [cornerRadius, cornerRadius, 0, 0],
										shadow: "floating",
										enter: "fade slide-down spring:0.22:0",
										exit: "fade slide-down spring:0.18:0",
									},
									[
										ui.row(
											{
												key: `floating-drag:${sid}`,
												grow: 1,
												shrink: true,
												minW: 0,
												h: 26,
												align: "center",
												gap: 4,
												cursor: "grab",
												label: "Drag to move",
												onDrag: view.Handler((ev) => {
													if (ev.phase === "down") {
														floatDraggingSessionId = sid;
														floatDragStart = {
															width: w,
															height: h,
															right,
															bottom,
														};

														return;
													}

													if (!floatDragStart) {
														return;
													}

													if (ev.cancelled) {
														f.right = floatDragStart.right;
														f.bottom = floatDragStart.bottom;
														floatDragStart = null;
														floatDraggingSessionId = null;
														fire();

														return;
													}

													const dx = ev.dx ?? 0;
													const dy = ev.dy ?? 0;

													const maxR = Math.max(
														FLOAT_EDGE_MARGIN,
														winW - floatDragStart.width - FLOAT_EDGE_MARGIN
													);

													const maxB = Math.max(
														FLOAT_EDGE_MARGIN,
														winH -
															floatDragStart.height -
															FLOAT_EDGE_MARGIN -
															FLOAT_HEADER_HEIGHT
													);

													f.right = clamp(
														floatDragStart.right - dx,
														FLOAT_EDGE_MARGIN,
														maxR
													);
													f.bottom = clamp(
														floatDragStart.bottom - dy,
														FLOAT_EDGE_MARGIN,
														maxB
													);

													if (ev.phase === "up") {
														floatDragStart = null;
														floatDraggingSessionId = null;
													}

													fire();
												}),
											},
											[
												ui.icon("grip-vertical", {
													size: 14,
													color: "text-weak",
												}),
											]
										),
										ui.row({ gap: 2, align: "center", justify: "end" }, [
											ui.iconButton({
												icon: "reset",
												size: "small",
												variant: "ghost",
												label: "Reset position & size",
												help: "Reset position & size",
												disabled:
													Math.abs(w - clamp(FLOAT_DEFAULT_WIDTH, minW, maxW)) <
														1 &&
													Math.abs(right - FLOAT_EDGE_MARGIN) < 1 &&
													Math.abs(bottom - FLOAT_EDGE_MARGIN) < 1,
												onPress: view.Handler(() => {
													f.width = FLOAT_DEFAULT_WIDTH;
													f.right = FLOAT_EDGE_MARGIN;
													f.bottom = FLOAT_EDGE_MARGIN;
													fire();
												}),
											}),
											ui.iconButton({
												icon: "layout-right",
												size: "small",
												variant: "ghost",
												label: "Dock to side panel",
												help: "Dock to side panel",
												onPress: view.Handler(() => {
													dockFloatingDevice(sid);
												}),
											}),
											ui.iconButton({
												icon: "close",
												size: "small",
												variant: "ghost",
												label: "Close floating panel",
												help: "Close floating panel",
												onPress: view.Handler(() => {
													closeFloatingDevice(sid);
												}),
											}),
										]),
									]
								)
							: null,

						// Device screen body nested cleanly inside the framed card
						ui.frame(
							{
								key: `floating-card:${sid}`,
								w,
								h,
								fill: slot.imageId ? undefined : "bg-base",
								outline: "border-weak",
								outlineWidth: 1,
								radius: cornerRadius,
								shadow: "floating",
							},
							[
								renderInteractiveSurface(view, slot, f.name, cornerRadius),

								...renderFloatingResizeHandles(
									view,
									sid,
									f,
									w,
									h,
									right,
									bottom,
									winW,
									winH,
									aspectRatio,
									minW
								),
							]
						),
					]
				)
			);
		},
	});

	// ---- Settings Page ----
	ctx.AddSettingsPage({
		id: "devices",
		title: "Devices",
		icon: "smartphone",
		render: (view) => {
			const st = serviceState;
			const version = `${changed.Version()}:${st?.revision ?? 0}`;

			return view.Memo("devices-settings", version, () =>
				ui.col({ w: "full", pad: 20, gap: 16 }, [
					ui.text("OpenCode Devices", { size: 16, weight: "semibold" }),
					ui.text(
						"Stream iOS Simulators and Android Emulators/devices natively using Rune GPU ui.surface.",
						{ size: 12, color: "text-weak" }
					),
					ui.row(
						{
							align: "center",
							justify: "between",
							pad: 12,
							fill: "surface-1",
							radius: 8,
						},
						[
							ui.text("Enable Device support", { size: 12, weight: "medium" }),
							ui.switch({
								checked: st?.deviceSupportEnabled ?? true,
								onChange: view.Handler((ev) => {
									task.spawn(async () => {
										const next = await rpc<DeviceServiceState>("configure", {
											enableDeviceSupport: Boolean(ev.checked),
										});

										if (next) {
											applyServiceState(next);
										}

										fire();
									});
								}),
							}),
						]
					),
					ui.row(
						{
							align: "center",
							justify: "between",
							pad: 12,
							fill: "surface-1",
							radius: 8,
						},
						[
							ui.text("Allow Agent device_* tools", {
								size: 12,
								weight: "medium",
							}),
							ui.switch({
								checked: st?.agentAccessEnabled ?? true,
								onChange: view.Handler((ev) => {
									task.spawn(async () => {
										const next = await rpc<DeviceServiceState>("configure", {
											enableAgentDeviceAccess: Boolean(ev.checked),
										});

										if (next) {
											applyServiceState(next);
										}

										fire();
									});
								}),
							}),
						]
					),
					ui.row(
						{
							align: "center",
							justify: "between",
							pad: 12,
							fill: "surface-1",
							radius: 8,
						},
						[
							ui.text("Auto-open floating mini-player for agent sessions", {
								size: 12,
								weight: "medium",
							}),
							ui.switch({
								checked: st?.autoShowFloatingPreview ?? false,
								onChange: view.Handler((ev) => {
									task.spawn(async () => {
										const next = await rpc<DeviceServiceState>("configure", {
											autoShowFloatingPreview: Boolean(ev.checked),
										});

										if (next) {
											applyServiceState(next);
										}

										fire();
									});
								}),
							}),
						]
					),
					ui.row(
						{
							align: "center",
							justify: "between",
							pad: 12,
							fill: "surface-1",
							radius: 8,
						},
						[
							ui.text("Video frame rate", { size: 12, weight: "medium" }),
							ui.select({
								value: String(st?.maxFps ?? 60),
								options: [
									{ value: "30", label: "30 fps" },
									{ value: "60", label: "60 fps" },
									{ value: "90", label: "90 fps" },
									{ value: "120", label: "120 fps" },
								],
								onChange: view.Handler((ev) => {
									const fps = Number(ev.value);

									if (!Number.isFinite(fps)) {
										return;
									}

									task.spawn(async () => {
										const next = await rpc<DeviceServiceState>("configure", {
											maxFps: fps,
										});

										if (next) {
											applyServiceState(next);
										}

										fire();
									});
								}),
							}),
						]
					),
					ui.col({ gap: 6, pad: 12, fill: "surface-1", radius: 8 }, [
						ui.text("Toolchain Diagnostics", { size: 12, weight: "semibold" }),
						ui.text(
							`Android (adb): ${st?.prerequisites.androidAvailable ? "Ready" : (st?.prerequisites.androidDetail ?? "Not found")}`,
							{ size: 11, color: "text-weak" }
						),
						ui.text(
							`FFmpeg (H.264 → JPEG): ${st?.prerequisites.ffmpegAvailable ? "Ready" : "Not found (required for Android streaming)"}`,
							{ size: 11, color: "text-weak" }
						),
						ui.text(
							`iOS (xcrun simctl): ${st?.prerequisites.iosAvailable ? "Ready" : (st?.prerequisites.iosDetail ?? "macOS only")}`,
							{ size: 11, color: "text-weak" }
						),
					]),
				])
			);
		},
	});

	// ---- Command Palette & Panel Menu ----
	ctx.AddCommand({
		id: "open-device-panel",
		title: "Open Device Panel",
		group: "Devices",
		section: "session",
		keywords: "device ios android simulator emulator phone",
		bind: "ctrl+alt+m",
		editable: true,
		requiresSession: true,
		run: () => {
			openNewDeviceTab();
		},
	});

	ctx.AddMenuItem({
		menu: "session.panel",
		id: "open-device",
		title: "Device",
		icon: "smartphone",
		keybind: "opencode-device.open-device-panel",
		run: (sessionId) => {
			openNewDeviceTab(sessionId);
		},
	});
});
