import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";

import { WebSocket } from "ws";

import type {
	AccessibilitySnapshot,
	ButtonName,
	DeviceActionPayload,
	DeviceDetail,
	DeviceOrientation,
	DeviceScreenshotResult,
	DeviceSummary,
	KeyInput,
	ScrollInput,
	TouchInput,
} from "../../types";
import { JpegStreamParser } from "../jpeg-parser";
import {
	clamp01,
	detectIosHomeEdge,
	displayToRawPoint,
	nextOrientation,
} from "../orientation";
import {
	buildDeviceEnv,
	execText,
	findFreePort,
	resolveServeSimCli,
	resolveSystemNode,
} from "../toolchain";
import type {
	ActiveDeviceStream,
	DeviceDriver,
	StreamCallbacks,
} from "../types";
import {
	bootIosSimulator,
	getIosDetail,
	listIosSimulators,
	performIosAction,
	shutdownIosSimulator,
	takeIosScreenshot,
} from "./simctl-discovery";

// USB HID Usage IDs for iOS Simulator keyboard injection (tag 0x06)
const IOS_HID_USAGE: Record<string, number> = {
	Enter: 0x28,
	Escape: 0x29,
	Backspace: 0x2a,
	Tab: 0x2b,
	" ": 0x2c,
	Space: 0x2c,
	"-": 0x2d,
	"=": 0x2e,
	"[": 0x2f,
	"]": 0x30,
	"\\": 0x31,
	";": 0x33,
	"'": 0x34,
	"`": 0x35,
	",": 0x36,
	".": 0x37,
	"/": 0x38,
	Delete: 0x4c,
	ArrowRight: 0x4f,
	ArrowLeft: 0x50,
	ArrowDown: 0x51,
	ArrowUp: 0x52,
};

for (let i = 0; i < 26; i++) {
	const lower = String.fromCharCode(97 + i);
	const upper = String.fromCharCode(65 + i);
	IOS_HID_USAGE[lower] = 0x04 + i;
	IOS_HID_USAGE[upper] = 0x04 + i;
}

for (let i = 1; i <= 9; i++) {
	IOS_HID_USAGE[String(i)] = 0x1d + i;
}

IOS_HID_USAGE["0"] = 0x27;

class ServeSimIosStream implements ActiveDeviceStream {
	public readonly deviceId: string;
	public readonly platform = "ios" as const;

	private proc: ChildProcess | null = null;
	private port: number | null = null;
	private inputWs: WebSocket | null = null;
	private inputAdmitted = false;
	private mjpegAbort: AbortController | null = null;
	private stopped = false;
	private orientation: DeviceOrientation = "portrait";
	private screenWidth = 390;
	private screenHeight = 844;
	private activeHomeEdge: number | undefined = undefined;
	private pinchActive = false;

	constructor(
		private readonly udid: string,
		private readonly opts: { maxFps: number; maxDimension: number },
		private readonly callbacks: StreamCallbacks
	) {
		this.deviceId = udid;
	}

	public async start(): Promise<void> {
		this.callbacks.onStatus({
			state: "connecting",
			detail: "Starting serve-sim for iOS Simulator…",
			inputReady: false,
			orientation: this.orientation,
			backend: "serve-sim",
		});

		const cli = resolveServeSimCli();

		if (!cli) {
			throw new Error(
				"serve-sim CLI not found. Install expo-device-hub or serve-sim on macOS to stream iOS Simulators."
			);
		}

		const port = await findFreePort();
		this.port = port;

		const args = [
			cli,
			"--host",
			"127.0.0.1",
			"--port",
			String(port),
			"--single-device",
			this.udid,
			"--transport",
			"http",
			"--max-dimension",
			String(this.opts.maxDimension || 1080),
			"--disable-share",
			"--quiet",
		];

		const proc = spawn(resolveSystemNode(), args, {
			env: buildDeviceEnv(),
			stdio: ["ignore", "pipe", "pipe"],
		});

		this.proc = proc;

		let logs = "";
		proc.stdout?.on("data", (d: Buffer) => {
			logs = (logs + d.toString()).slice(-2000);
		});
		proc.stderr?.on("data", (d: Buffer) => {
			logs = (logs + d.toString()).slice(-2000);
		});

		proc.on("exit", (code) => {
			if (!this.stopped) {
				void this.stop();
				this.callbacks.onClose?.(`serve-sim exited (${code})`);
			}
		});

		// Wait for /readyz on the per-device serve-sim
		const deadline = Date.now() + 45_000;

		while (Date.now() < deadline && !this.stopped) {
			if (proc.exitCode !== null) {
				throw new Error(
					`serve-sim exited during startup (${proc.exitCode}): ${logs.trim()}`
				);
			}

			try {
				const res = await fetch(`http://127.0.0.1:${port}/readyz`, {
					signal: AbortSignal.timeout(2000),
				});

				if (res.ok) {
					break;
				}
			} catch {
				// retry
			}

			await new Promise((r) => setTimeout(r, 250));
		}

		// Hide Simulator.app window on macOS so OpenCode panel is the primary viewport
		execText(
			"osascript",
			[
				"-e",
				'tell application "System Events" to set visible of process "Simulator" to false',
			],
			3000
		).catch(() => {});

		this.connectInputWs(port);
		this.startMjpegStream(port);
	}

	private connectInputWs(port: number): void {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		this.inputWs = ws;
		this.inputAdmitted = false;

		ws.on("message", (data: Buffer) => {
			if (!Buffer.isBuffer(data) || data.length === 0) {
				return;
			}

			const tag = data[0];

			if (tag === 0x83) {
				this.inputAdmitted = true;
				this.callbacks.onStatus({
					state: "streaming",
					inputReady: true,
					orientation: this.orientation,
					backend: "serve-sim",
				});
			} else if (tag === 0x82) {
				try {
					const cfg = JSON.parse(data.subarray(1).toString("utf-8")) as {
						width?: number;
						height?: number;
						orientation?: DeviceOrientation;
					};

					if (cfg.width && cfg.height) {
						this.screenWidth = cfg.width;
						this.screenHeight = cfg.height;
					}

					if (cfg.orientation) {
						this.orientation = cfg.orientation;
					}
				} catch {
					// ignore
				}
			}
		});

		ws.on("close", () => {
			this.inputAdmitted = false;

			if (!this.stopped && this.port === port) {
				setTimeout(() => {
					if (!this.stopped) {
						this.connectInputWs(port);
					}
				}, 1000);
			}
		});
	}

	private startMjpegStream(port: number): void {
		const abort = new AbortController();
		this.mjpegAbort = abort;

		const run = async () => {
			const parser = new JpegStreamParser((jpeg, w, h) => {
				if (this.stopped) {
					return;
				}

				if (w > 0 && h > 0) {
					this.screenWidth = w;
					this.screenHeight = h;
				}

				this.callbacks.onFrame({
					jpeg,
					width: this.screenWidth,
					height: this.screenHeight,
					orientation: this.orientation,
				});
			});

			while (!this.stopped) {
				try {
					const res = await fetch(`http://127.0.0.1:${port}/stream.mjpeg`, {
						signal: abort.signal,
					});

					if (!res.ok || !res.body) {
						throw new Error(`HTTP ${res.status}`);
					}

					const reader = res.body.getReader();

					while (!this.stopped) {
						const { value, done } = await reader.read();

						if (done) {
							break;
						}

						if (value && value.length > 0) {
							parser.push(Buffer.from(value));
						}
					}
				} catch {
					if (this.stopped) {
						return;
					}

					parser.reset();
					await new Promise((r) => setTimeout(r, 800));
				}
			}
		};

		run().catch(() => {});
	}

	private sendBinaryTag(tag: number, obj: Record<string, unknown>): void {
		if (
			!this.inputWs ||
			this.inputWs.readyState !== WebSocket.OPEN ||
			!this.inputAdmitted
		) {
			return;
		}

		const json = Buffer.from(JSON.stringify(obj), "utf-8");
		const frame = Buffer.alloc(1 + json.length);
		frame[0] = tag;
		json.copy(frame, 1);
		this.inputWs.send(frame);
	}

	public sendTouch(input: TouchInput): void {
		const type =
			input.phase === "down" ? "begin" : input.phase === "up" ? "end" : "move";

		const raw = displayToRawPoint(input.nx, input.ny, this.orientation);

		if (input.alt || this.pinchActive) {
			if (input.phase === "down" && input.alt) {
				this.pinchActive = true;
			}

			if (this.pinchActive) {
				const mirror = displayToRawPoint(
					1 - input.nx,
					1 - input.ny,
					this.orientation
				);

				this.sendBinaryTag(0x05, {
					type,
					touches: [
						{ id: 1, x: raw.x, y: raw.y },
						{ id: 2, x: mirror.x, y: mirror.y },
					],
				});

				if (input.phase === "up") {
					this.pinchActive = false;
				}

				return;
			}
		}

		if (input.phase === "down") {
			this.activeHomeEdge = detectIosHomeEdge(input.ny, "down");
		}

		const payload: Record<string, unknown> = { type, x: raw.x, y: raw.y };

		if (this.activeHomeEdge !== undefined) {
			payload.edge = this.activeHomeEdge;
		}

		this.sendBinaryTag(0x03, payload);

		if (input.phase === "up") {
			this.activeHomeEdge = undefined;
		}
	}

	public sendScroll(input: ScrollInput): void {
		const raw = displayToRawPoint(input.nx, input.ny, this.orientation);
		this.sendBinaryTag(0x0b, {
			x: raw.x,
			y: raw.y,
			dx: input.dx,
			dy: input.dy,
		});
	}

	public sendKey(input: KeyInput): void {
		const usage = IOS_HID_USAGE[input.key];

		if (usage !== undefined) {
			this.sendBinaryTag(0x06, { type: input.phase, usage });
		}
	}

	public sendText(text: string): void {
		for (const ch of text) {
			const usage = IOS_HID_USAGE[ch];

			if (usage !== undefined) {
				const needsShift = ch >= "A" && ch <= "Z";

				if (needsShift) {
					this.sendBinaryTag(0x06, { type: "down", usage: 0xe1 });
				}

				this.sendBinaryTag(0x06, { type: "down", usage });
				this.sendBinaryTag(0x06, { type: "up", usage });

				if (needsShift) {
					this.sendBinaryTag(0x06, { type: "up", usage: 0xe1 });
				}
			}
		}
	}

	public sendButton(button: ButtonName): void {
		const map: Record<ButtonName, string> = {
			home: "home",
			back: "home",
			recents: "app_switcher",
			app_switcher: "app_switcher",
			power: "lock",
			volume_up: "volume_up",
			volume_down: "volume_down",
		};

		this.sendBinaryTag(0x04, { button: map[button] ?? "home" });
	}

	public rotate(orientation?: DeviceOrientation): void {
		this.orientation = orientation ?? nextOrientation(this.orientation);
		this.sendBinaryTag(0x07, { orientation: this.orientation });
	}

	public async stop(): Promise<void> {
		this.stopped = true;

		if (this.mjpegAbort) {
			this.mjpegAbort.abort();
			this.mjpegAbort = null;
		}

		if (this.inputWs) {
			try {
				this.inputWs.close();
			} catch {
				// ignore
			}

			this.inputWs = null;
		}

		if (this.proc) {
			try {
				this.proc.kill("SIGTERM");
			} catch {
				// ignore
			}

			this.proc = null;
		}
	}
}

export class IosDeviceDriver implements DeviceDriver {
	public readonly platform = "ios" as const;

	public async listDevices(hostId: string): Promise<DeviceSummary[]> {
		return await listIosSimulators(hostId);
	}

	public async bootDevice(device: DeviceSummary): Promise<string> {
		return await bootIosSimulator(device.id);
	}

	public async shutdownDevice(device: DeviceSummary): Promise<void> {
		return await shutdownIosSimulator(device.id);
	}

	public async startStream(
		device: DeviceSummary,
		opts: { maxFps: number; maxDimension: number },
		callbacks: StreamCallbacks
	): Promise<ActiveDeviceStream> {
		const stream = new ServeSimIosStream(device.id, opts, callbacks);
		await stream.start();

		return stream;
	}

	public async screenshot(
		device: DeviceSummary
	): Promise<DeviceScreenshotResult> {
		return await takeIosScreenshot(device.id);
	}

	public async getDetail(device: DeviceSummary): Promise<DeviceDetail> {
		return await getIosDetail(device);
	}

	public async performAction(
		device: DeviceSummary,
		action: DeviceActionPayload
	): Promise<DeviceDetail> {
		return await performIosAction(device, action);
	}

	public async getAccessibility(
		_device: DeviceSummary
	): Promise<AccessibilitySnapshot> {
		return { width: 390, height: 844, nodes: [] };
	}

	public async tap(
		device: DeviceSummary,
		nx: number,
		ny: number
	): Promise<void> {
		await execText(
			"axe",
			[
				"tap",
				"-x",
				String(Math.round(clamp01(nx) * 390)),
				"-y",
				String(Math.round(clamp01(ny) * 844)),
				"--udid",
				device.id,
			],
			10_000
		);
	}

	public async swipe(
		device: DeviceSummary,
		fromX: number,
		fromY: number,
		toX: number,
		toY: number,
		durationMs = 300
	): Promise<void> {
		await execText(
			"axe",
			[
				"swipe",
				"--start-x",
				String(Math.round(clamp01(fromX) * 390)),
				"--start-y",
				String(Math.round(clamp01(fromY) * 844)),
				"--end-x",
				String(Math.round(clamp01(toX) * 390)),
				"--end-y",
				String(Math.round(clamp01(toY) * 844)),
				"--duration",
				String(durationMs / 1000),
				"--udid",
				device.id,
			],
			10_000
		);
	}

	public async typeText(device: DeviceSummary, text: string): Promise<void> {
		await execText("axe", ["type", text, "--udid", device.id], 10_000);
	}

	public async pressButton(
		device: DeviceSummary,
		button: ButtonName
	): Promise<void> {
		const map: Record<ButtonName, string> = {
			home: "home",
			back: "home",
			recents: "home",
			app_switcher: "home",
			power: "lock",
			volume_up: "volume-up",
			volume_down: "volume-down",
		};

		await execText(
			"axe",
			["button", map[button] ?? "home", "--udid", device.id],
			10_000
		);
	}

	public async dispose(): Promise<void> {
		// Streams stopped by BridgeServer
	}
}
