import { afterEach, describe, expect, test } from "bun:test";

import { WebSocket } from "ws";

import {
	DeviceBridgeServer,
	FRAME_OPCODE_JPEG,
	FRAME_OPCODE_STATUS,
} from "../src/bridge-server";
import type {
	ActiveDeviceStream,
	DeviceDriver,
	StreamCallbacks,
} from "../src/drivers/types";
import { DevicePool } from "../src/pool";
import type {
	DeviceSummary,
	KeyInput,
	ScrollInput,
	TouchInput,
} from "../src/types";

function createMockDriver() {
	const events: { kind: string; payload: unknown }[] = [];
	const allCallbacks: StreamCallbacks[] = [];
	let callbacks: StreamCallbacks | null = null;
	let startedCount = 0;
	let stopCount = 0;
	let lastOpts: { maxFps: number; maxDimension: number } | null = null;

	const active: ActiveDeviceStream = {
		deviceId: "mock-emu-1",
		platform: "android",
		sendTouch: (t: TouchInput) => events.push({ kind: "touch", payload: t }),
		sendScroll: (s: ScrollInput) => events.push({ kind: "scroll", payload: s }),
		sendKey: (k: KeyInput) => events.push({ kind: "key", payload: k }),
		sendText: (text: string) => events.push({ kind: "text", payload: text }),
		sendButton: (button) => events.push({ kind: "button", payload: button }),
		rotate: (o) => events.push({ kind: "rotate", payload: o }),
		stop: async () => {
			stopCount++;
			events.push({ kind: "stop", payload: true });
		},
	};

	const driver: DeviceDriver = {
		platform: "android",
		listDevices: async () => [],
		bootDevice: async (d) => d.id,
		shutdownDevice: async () => {},
		startStream: async (_dev, opts, cb) => {
			startedCount++;
			lastOpts = opts;
			callbacks = cb;
			allCallbacks.push(cb);
			cb.onStatus({
				state: "streaming",
				inputReady: true,
				orientation: "portrait",
				backend: "mock",
			});

			return active;
		},
		screenshot: async () => ({
			mimeType: "image/png",
			data: "",
			width: 100,
			height: 200,
		}),
		getDetail: async (d) => ({
			hostId: d.hostId,
			deviceId: d.id,
			platform: d.platform,
		}),
		performAction: async (d) => ({
			hostId: d.hostId,
			deviceId: d.id,
			platform: d.platform,
		}),
		getAccessibility: async () => ({ width: 100, height: 200, nodes: [] }),
		tap: async () => {},
		swipe: async () => {},
		typeText: async () => {},
		pressButton: async () => {},
		dispose: async () => {},
	};

	return {
		driver,
		events,
		allCallbacks,
		getStartedCount: () => startedCount,
		getStopCount: () => stopCount,
		getLastOpts: () => lastOpts,
		emitFrame: (tagByte: number, w = 360, h = 780) => {
			callbacks?.onFrame({
				jpeg: Buffer.from([0xff, 0xd8, tagByte, 0xff, 0xd9]),
				width: w,
				height: h,
				orientation: "portrait",
			});
		},
	};
}

describe("DeviceBridgeServer", () => {
	let bridge: DeviceBridgeServer | null = null;

	afterEach(async () => {
		if (bridge) {
			await bridge.stop();
			bridge = null;
		}
	});

	test("enforces auth token, caches latest frame, paces backpressure, and routes input", async () => {
		const mock = createMockDriver();

		const device: DeviceSummary = {
			hostId: "local",
			id: "mock-emu-1",
			platform: "android",
			name: "Mock Pixel",
			version: "Android 15",
			booted: true,
			physical: false,
		};

		bridge = new DeviceBridgeServer((hostId, deviceId) => {
			if (hostId === "local" && deviceId === "mock-emu-1") {
				return { device, driver: mock.driver, maxFps: 30, maxDimension: 1080 };
			}

			return null;
		});

		const wsUrl = await bridge.start();

		// 1. Wrong token must fail upgrade
		await expect(
			new Promise<void>((resolve, reject) => {
				const bad = new WebSocket(
					`${wsUrl}/stream/local/mock-emu-1?token=wrong`
				);

				bad.on("open", () => {
					reject(new Error("Should not have connected"));
				});
				bad.on("error", () => {
					resolve();
				});
			})
		).resolves.toBeUndefined();

		// 2. Authorized client connects
		const ws1 = new WebSocket(
			`${wsUrl}/stream/local/mock-emu-1?token=${bridge.token}`
		);

		const frames1: Buffer[] = [];
		const statuses1: unknown[] = [];

		await new Promise<void>((resolve, reject) => {
			ws1.on("open", () => {
				resolve();
			});
			ws1.on("error", reject);
		});

		ws1.on("message", (raw: Buffer) => {
			const buf = Buffer.from(raw);

			if (buf[0] === FRAME_OPCODE_STATUS) {
				statuses1.push(JSON.parse(buf.subarray(1).toString("utf-8")));
			} else if (buf[0] === FRAME_OPCODE_JPEG) {
				frames1.push(buf);
			}
		});

		await new Promise((r) => setTimeout(r, 40));

		// Emit 4 frames WITHOUT client sending ack -> client should only get frame #1 (backpressure!)
		mock.emitFrame(0x01);
		mock.emitFrame(0x02);
		mock.emitFrame(0x03);
		mock.emitFrame(0x04);
		await new Promise((r) => setTimeout(r, 40));

		expect(frames1.length).toBe(1);
		expect(frames1[0].readUInt16BE(1)).toBe(360);
		expect(frames1[0].readUInt16BE(3)).toBe(780);
		expect(frames1[0][8]).toBe(0x01);

		// Now client sends ack -> should receive ONLY the latest cached frame (#4), dropping #2 and #3!
		ws1.send(JSON.stringify({ t: "ack" }));
		await new Promise((r) => setTimeout(r, 40));
		expect(frames1.length).toBe(2);
		expect(frames1[1][8]).toBe(0x04);

		// 3. Second client connects -> immediately receives cached frame #4 without restarting driver!
		const ws2 = new WebSocket(
			`${wsUrl}/stream/local/mock-emu-1?token=${bridge.token}`
		);

		const frames2: Buffer[] = [];
		ws2.on("message", (raw: Buffer) => {
			const buf = Buffer.from(raw);

			if (buf[0] === FRAME_OPCODE_JPEG) {
				frames2.push(buf);
			}
		});
		await new Promise((r) => setTimeout(r, 50));
		expect(frames2.length).toBe(1);
		expect(frames2[0][8]).toBe(0x04);
		expect(mock.getStartedCount()).toBe(1);

		// 4. Input routing (touch, scroll, key, button, paste, rotate)
		ws1.send(
			JSON.stringify({
				t: "touch",
				phase: "down",
				nx: 0.25,
				ny: 0.75,
				alt: true,
			})
		);
		ws1.send(JSON.stringify({ t: "scroll", nx: 0.5, ny: 0.5, dx: 0, dy: -40 }));
		ws1.send(JSON.stringify({ t: "key", phase: "down", key: "Enter" }));
		ws1.send(JSON.stringify({ t: "paste", text: "hello" }));
		ws1.send(JSON.stringify({ t: "button", name: "home" }));
		ws1.send(JSON.stringify({ t: "rotate" }));
		await new Promise((r) => setTimeout(r, 40));

		expect(mock.events.map((e) => e.kind)).toEqual([
			"touch",
			"scroll",
			"key",
			"text",
			"button",
			"rotate",
		]);

		ws1.close();
		ws2.close();
	});

	test("restartAllStreams applies updated maxFps to active streams without dropping clients", async () => {
		const mock = createMockDriver();

		const device: DeviceSummary = {
			hostId: "local",
			id: "mock-emu-1",
			platform: "android",
			name: "Mock Pixel",
			version: "Android 15",
			booted: true,
			physical: false,
		};

		let currentFps = 60;
		bridge = new DeviceBridgeServer((hostId, deviceId) => {
			if (hostId === "local" && deviceId === "mock-emu-1") {
				return {
					device,
					driver: mock.driver,
					maxFps: currentFps,
					maxDimension: 1080,
				};
			}

			return null;
		});

		const wsUrl = await bridge.start();

		const ws = new WebSocket(
			`${wsUrl}/stream/local/mock-emu-1?token=${bridge.token}`
		);

		await new Promise<void>((resolve, reject) => {
			ws.on("open", () => {
				resolve();
			});
			ws.on("error", reject);
		});
		await new Promise((r) => setTimeout(r, 40));

		expect(mock.getStartedCount()).toBe(1);
		expect(mock.getLastOpts()?.maxFps).toBe(60);

		currentFps = 120;
		await bridge.restartAllStreams();
		await new Promise((r) => setTimeout(r, 40));

		expect(mock.getStartedCount()).toBe(2);
		expect(mock.getLastOpts()?.maxFps).toBe(120);
		expect(ws.readyState).toBe(WebSocket.OPEN);

		ws.close();
	});

	test("stops dying stream on onClose and ignores stale onClose callbacks from previous generations", async () => {
		const mock = createMockDriver();

		const device: DeviceSummary = {
			hostId: "local",
			id: "mock-emu-1",
			platform: "android",
			name: "Mock Pixel",
			version: "Android 15",
			booted: true,
			physical: false,
		};

		bridge = new DeviceBridgeServer((hostId, deviceId) => {
			if (hostId === "local" && deviceId === "mock-emu-1") {
				return {
					device,
					driver: mock.driver,
					maxFps: 60,
					maxDimension: 1080,
				};
			}

			return null;
		});

		const wsUrl = await bridge.start();
		const ws = new WebSocket(
			`${wsUrl}/stream/local/mock-emu-1?token=${bridge.token}`
		);

		await new Promise<void>((resolve, reject) => {
			ws.on("open", () => {
				resolve();
			});
			ws.on("error", reject);
		});
		await new Promise((r) => setTimeout(r, 40));

		expect(mock.getStartedCount()).toBe(1);
		const firstCb = mock.allCallbacks[0];

		// Restart stream so generation advances to 2
		await bridge.restartAllStreams();
		await new Promise((r) => setTimeout(r, 40));
		expect(mock.getStartedCount()).toBe(2);
		expect(mock.getStopCount()).toBe(1);
		expect(bridge.getActiveStream("local", "mock-emu-1")).not.toBeNull();

		// Stale onClose from generation 1 must be completely ignored
		firstCb.onClose?.("stale scrcpy video socket closed");
		expect(bridge.getActiveStream("local", "mock-emu-1")).not.toBeNull();
		expect(mock.getStopCount()).toBe(1);

		// Current generation onClose must stop the active stream and clear it
		const secondCb = mock.allCallbacks[1];
		secondCb.onClose?.("ffmpeg exited (1)");
		expect(bridge.getActiveStream("local", "mock-emu-1")).toBeNull();
		expect(mock.getStopCount()).toBe(2);

		// Duplicate onClose from the same generation must not call stop() again
		secondCb.onClose?.("scrcpy-server exited (1)");
		expect(mock.getStopCount()).toBe(2);

		ws.close();
	});

	test("DevicePool.init deduplicates concurrent calls so bridgeWsUrl is always ready", async () => {
		const pool = new DevicePool();
		try {
			const [r1, r2] = await Promise.all([
				pool.init().then(() => pool.getState().bridgeWsUrl),
				pool.init().then(() => pool.getState().bridgeWsUrl),
			]);
			expect(r1).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
			expect(r2).toBe(r1);
		} finally {
			await pool.dispose();
		}
	});
});
