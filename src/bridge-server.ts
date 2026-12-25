import crypto from "node:crypto";
import http from "node:http";

import { WebSocket, WebSocketServer } from "ws";

import { ORIENTATION_TO_CODE } from "./drivers/orientation";
import type {
	ActiveDeviceStream,
	DeviceDriver,
	StreamFrame,
} from "./drivers/types";
import type {
	BridgeClientMessage,
	BridgeStatusMessage,
	DeviceSummary,
} from "./types";

export const FRAME_OPCODE_JPEG = 0x01;
export const FRAME_OPCODE_STATUS = 0x03;

const PARKING_TTL_MS = 60_000;

interface ClientSlot {
	ws: WebSocket;
	inFlight: number;
	pendingFrame: Buffer | null;
}

interface ManagedStream {
	key: string;
	device: DeviceSummary;
	driver: DeviceDriver;
	active: ActiveDeviceStream | null;
	starting: Promise<void> | null;
	generation: number;
	reconnectTimer: ReturnType<typeof setTimeout> | null;
	consecutiveFailures: number;
	clients: Set<ClientSlot>;
	latestEnvelope: Buffer | null;
	latestStatus: BridgeStatusMessage;
	parkTimer: ReturnType<typeof setTimeout> | null;
	frameCountWindow: number;
	fpsTimer: ReturnType<typeof setInterval> | null;
}

export function encodeJpegEnvelope(frame: StreamFrame): Buffer {
	const header = Buffer.alloc(6);
	header.writeUInt8(FRAME_OPCODE_JPEG, 0);
	header.writeUInt16BE(Math.min(0xff_ff, Math.max(0, frame.width)), 1);
	header.writeUInt16BE(Math.min(0xff_ff, Math.max(0, frame.height)), 3);
	header.writeUInt8(ORIENTATION_TO_CODE[frame.orientation] ?? 0, 5);

	return Buffer.concat([header, frame.jpeg]);
}

export function encodeStatusEnvelope(status: BridgeStatusMessage): Buffer {
	const json = Buffer.from(JSON.stringify(status), "utf-8");
	const out = Buffer.alloc(1 + json.length);
	out[0] = FRAME_OPCODE_STATUS;
	json.copy(out, 1);

	return out;
}

export class DeviceBridgeServer {
	private server: http.Server | null = null;
	private wss: WebSocketServer | null = null;
	private port: number | null = null;
	private readonly authToken = crypto.randomBytes(24).toString("hex");
	private readonly streams = new Map<string, ManagedStream>();

	constructor(
		private readonly resolveDevice: (
			hostId: string,
			deviceId: string
		) => {
			device: DeviceSummary;
			driver: DeviceDriver;
			maxFps: number;
			maxDimension: number;
		} | null
	) {}

	public get wsUrl(): string | null {
		return this.port ? `ws://127.0.0.1:${this.port}` : null;
	}

	public get token(): string {
		return this.authToken;
	}

	public async start(): Promise<string> {
		if (this.wsUrl) {
			return this.wsUrl;
		}

		this.wss = new WebSocketServer({ noServer: true });
		this.server = http.createServer((req, res) => {
			if (req.url === "/health") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ ok: true, activeStreams: this.streams.size }));

				return;
			}

			res.writeHead(404);
			res.end("Not found");
		});

		this.server.on("upgrade", (req, socket, head) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			const token = url.searchParams.get("token");

			if (token !== this.authToken) {
				socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
				socket.destroy();

				return;
			}

			const match = /^\/stream\/([^/]+)\/([^/]+)$/.exec(url.pathname);

			if (!match || !this.wss) {
				socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
				socket.destroy();

				return;
			}

			const hostId = decodeURIComponent(match[1]);
			const deviceId = decodeURIComponent(match[2]);

			this.wss.handleUpgrade(req, socket, head, (ws) => {
				this.attachClient(ws, hostId, deviceId);
			});
		});

		await new Promise<void>((resolve, reject) => {
			this.server!.once("error", reject);
			this.server!.listen(0, "127.0.0.1", () => {
				const addr = this.server!.address();
				this.port = typeof addr === "object" && addr ? addr.port : 0;
				resolve();
			});
		});

		return this.wsUrl!;
	}

	public async stop(): Promise<void> {
		const keys = [...this.streams.keys()];
		await Promise.all(keys.map(async (k) => this.disposeStream(k)));

		if (this.wss) {
			for (const client of this.wss.clients) {
				try {
					client.close();
				} catch {
					// ignore
				}
			}

			this.wss.close();
			this.wss = null;
		}

		if (this.server) {
			await new Promise<void>((resolve) =>
				this.server!.close(() => {
					resolve();
				})
			);
			this.server = null;
		}

		this.port = null;
	}

	public async stopDeviceStream(
		hostId: string,
		deviceId: string
	): Promise<void> {
		await this.disposeStream(`${hostId}:${deviceId}`);
	}

	public getActiveStream(
		hostId: string,
		deviceId: string
	): ActiveDeviceStream | null {
		return this.streams.get(`${hostId}:${deviceId}`)?.active ?? null;
	}

	public async restartAllStreams(): Promise<void> {
		const list = [...this.streams.values()];
		await Promise.all(
			list.map(async (managed) => {
				if (managed.starting) {
					await managed.starting.catch(() => {});
				}

				if (this.streams.get(managed.key) !== managed) {
					return;
				}

				if (managed.reconnectTimer) {
					clearTimeout(managed.reconnectTimer);
					managed.reconnectTimer = null;
				}

				managed.generation++;

				if (managed.fpsTimer) {
					clearInterval(managed.fpsTimer);
					managed.fpsTimer = null;
				}

				if (managed.active) {
					const prev = managed.active;
					managed.active = null;
					await prev.stop().catch(() => {});
				}

				if (this.streams.get(managed.key) !== managed) {
					return;
				}

				if (managed.clients.size > 0) {
					const resolved = this.resolveDevice(
						managed.device.hostId,
						managed.device.id
					);

					if (resolved) {
						managed.device = resolved.device;
						managed.driver = resolved.driver;
						this.startManagedStream(
							managed,
							resolved.maxFps,
							resolved.maxDimension
						);
					}
				}
			})
		);
	}

	private attachClient(ws: WebSocket, hostId: string, deviceId: string): void {
		const resolved = this.resolveDevice(hostId, deviceId);

		if (!resolved) {
			const errStatus: BridgeStatusMessage = {
				state: "error",
				detail: `Device ${deviceId} not found or not booted`,
				inputReady: false,
				orientation: "portrait",
				width: 0,
				height: 0,
				fps: 0,
				backend: "none",
			};

			ws.send(encodeStatusEnvelope(errStatus), { binary: true });
			ws.close(1008, "Device not found");

			return;
		}

		const key = `${hostId}:${deviceId}`;
		let managed = this.streams.get(key);

		if (!managed) {
			managed = {
				key,
				device: resolved.device,
				driver: resolved.driver,
				active: null,
				starting: null,
				generation: 0,
				reconnectTimer: null,
				consecutiveFailures: 0,
				clients: new Set(),
				latestEnvelope: null,
				latestStatus: {
					state: "connecting",
					detail: "Connecting to device…",
					inputReady: false,
					orientation: "portrait",
					width: 0,
					height: 0,
					fps: 0,
					backend: resolved.device.platform === "ios" ? "serve-sim" : "scrcpy",
				},
				parkTimer: null,
				frameCountWindow: 0,
				fpsTimer: null,
			};
			this.streams.set(key, managed);
		}

		if (managed.parkTimer) {
			clearTimeout(managed.parkTimer);
			managed.parkTimer = null;
		}

		const slot: ClientSlot = { ws, inFlight: 0, pendingFrame: null };
		managed.clients.add(slot);

		// Send immediate status + cached latest frame so first paint is instant (1-try open!)
		ws.send(encodeStatusEnvelope(managed.latestStatus), { binary: true });

		if (managed.latestEnvelope) {
			this.sendFrameToSlot(slot, managed.latestEnvelope);
		}

		// Start underlying driver stream if not yet running
		if (!managed.active && !managed.starting) {
			this.startManagedStream(managed, resolved.maxFps, resolved.maxDimension);
		}

		ws.on("message", (data, isBinary) => {
			if (isBinary) {
				return;
			}

			try {
				const msg = JSON.parse(data.toString("utf-8")) as BridgeClientMessage;
				this.handleClientMessage(managed, slot, msg);
			} catch {
				// ignore malformed control message
			}
		});

		const onDisconnect = () => {
			managed.clients.delete(slot);

			if (managed.clients.size === 0 && !managed.parkTimer) {
				// Park stream for 60s so switching tabs resumes instantly
				managed.parkTimer = setTimeout(() => {
					this.disposeStream(key).catch(() => {});
				}, PARKING_TTL_MS);
			}
		};

		ws.on("close", onDisconnect);
		ws.on("error", onDisconnect);
	}

	private startManagedStream(
		managed: ManagedStream,
		maxFps: number,
		maxDimension: number
	): void {
		if (managed.reconnectTimer) {
			clearTimeout(managed.reconnectTimer);
			managed.reconnectTimer = null;
		}

		if (managed.fpsTimer) {
			clearInterval(managed.fpsTimer);
			managed.fpsTimer = null;
		}

		const gen = ++managed.generation;
		let closedBeforeResolve = false;

		managed.fpsTimer = setInterval(() => {
			managed.latestStatus.fps = managed.frameCountWindow;
			managed.frameCountWindow = 0;
		}, 1000);

		managed.starting = managed.driver
			.startStream(
				managed.device,
				{ maxFps, maxDimension },
				{
					onFrame: (frame) => {
						if (
							managed.generation !== gen ||
							this.streams.get(managed.key) !== managed
						) {
							return;
						}

						managed.consecutiveFailures = 0;
						managed.frameCountWindow++;
						managed.latestStatus.width = frame.width;
						managed.latestStatus.height = frame.height;
						managed.latestStatus.orientation = frame.orientation;

						if (managed.latestStatus.state !== "streaming") {
							managed.latestStatus.state = "streaming";
							managed.latestStatus.detail = undefined;
							this.broadcastStatus(managed);
						}

						const envelope = encodeJpegEnvelope(frame);
						managed.latestEnvelope = envelope;

						for (const client of managed.clients) {
							this.sendFrameToSlot(client, envelope);
						}
					},
					onStatus: (st) => {
						if (
							managed.generation !== gen ||
							this.streams.get(managed.key) !== managed
						) {
							return;
						}

						managed.latestStatus = {
							...managed.latestStatus,
							state: st.state,
							detail: st.detail,
							inputReady: st.inputReady,
							orientation: st.orientation,
							backend: st.backend,
						};
						this.broadcastStatus(managed);
					},
					onClose: (reason) => {
						if (
							managed.generation !== gen ||
							this.streams.get(managed.key) !== managed
						) {
							return;
						}

						closedBeforeResolve = true;
						const prev = managed.active;
						managed.active = null;

						if (prev) {
							void prev.stop().catch(() => {});
						}

						managed.latestStatus = {
							...managed.latestStatus,
							state: "reconnecting",
							detail: reason ?? "Stream disconnected",
							inputReady: false,
						};
						this.broadcastStatus(managed);

						// Auto-reconnect if clients are still attached (with capped backoff and single timer)
						if (
							managed.clients.size > 0 &&
							this.streams.get(managed.key) === managed
						) {
							if (managed.reconnectTimer) {
								clearTimeout(managed.reconnectTimer);
							}

							const backoffMs = Math.min(
								10_000,
								1200 * 2 ** Math.min(managed.consecutiveFailures, 4)
							);
							managed.consecutiveFailures++;

							managed.reconnectTimer = setTimeout(() => {
								managed.reconnectTimer = null;

								if (
									managed.generation === gen &&
									managed.clients.size > 0 &&
									!managed.active &&
									!managed.starting &&
									this.streams.get(managed.key) === managed
								) {
									this.startManagedStream(managed, maxFps, maxDimension);
								}
							}, backoffMs);
						}
					},
				}
			)
			.then((active) => {
				if (
					closedBeforeResolve ||
					managed.generation !== gen ||
					this.streams.get(managed.key) !== managed
				) {
					void active.stop().catch(() => {});

					return;
				}

				managed.active = active;
			})
			.catch((error) => {
				if (
					managed.generation !== gen ||
					this.streams.get(managed.key) !== managed
				) {
					return;
				}

				managed.latestStatus = {
					...managed.latestStatus,
					state: "error",
					detail: error instanceof Error ? error.message : String(error),
					inputReady: false,
				};
				this.broadcastStatus(managed);
			})
			.finally(() => {
				if (managed.generation === gen) {
					managed.starting = null;
				}
			});
	}

	private sendFrameToSlot(slot: ClientSlot, envelope: Buffer): void {
		if (slot.ws.readyState !== WebSocket.OPEN) {
			return;
		}

		if (slot.inFlight >= 1) {
			// Latest-frame wins: overwrite 1-slot buffer instead of queuing stale frames
			slot.pendingFrame = envelope;

			return;
		}

		slot.inFlight++;
		slot.ws.send(envelope, { binary: true });
	}

	private broadcastStatus(managed: ManagedStream): void {
		const env = encodeStatusEnvelope(managed.latestStatus);

		for (const slot of managed.clients) {
			if (slot.ws.readyState === WebSocket.OPEN) {
				slot.ws.send(env, { binary: true });
			}
		}
	}

	private handleClientMessage(
		managed: ManagedStream,
		slot: ClientSlot,
		msg: BridgeClientMessage
	): void {
		if (msg.t === "ack") {
			slot.inFlight = Math.max(0, slot.inFlight - 1);

			if (slot.pendingFrame && slot.inFlight < 1) {
				const next = slot.pendingFrame;
				slot.pendingFrame = null;
				this.sendFrameToSlot(slot, next);
			}

			return;
		}

		const { active } = managed;

		if (!active) {
			return;
		}

		switch (msg.t) {
			case "touch": {
				active.sendTouch({
					phase: msg.phase,
					nx: msg.nx,
					ny: msg.ny,
					alt: msg.alt,
				});
				break;
			}

			case "scroll": {
				active.sendScroll({ nx: msg.nx, ny: msg.ny, dx: msg.dx, dy: msg.dy });
				break;
			}

			case "key": {
				active.sendKey({
					phase: msg.phase,
					key: msg.key,
					text: msg.text,
					shift: msg.shift,
					ctrl: msg.ctrl,
					alt: msg.alt,
					meta: msg.meta,
					mod: msg.mod,
				});
				break;
			}

			case "paste": {
				active.sendText(msg.text);
				break;
			}

			case "button": {
				active.sendButton(msg.name);
				break;
			}

			case "rotate": {
				active.rotate(msg.orientation);
				break;
			}
		}
	}

	private async disposeStream(key: string): Promise<void> {
		const managed = this.streams.get(key);

		if (!managed) {
			return;
		}

		this.streams.delete(key);
		managed.generation++;

		if (managed.reconnectTimer) {
			clearTimeout(managed.reconnectTimer);
			managed.reconnectTimer = null;
		}

		if (managed.parkTimer) {
			clearTimeout(managed.parkTimer);
			managed.parkTimer = null;
		}

		if (managed.fpsTimer) {
			clearInterval(managed.fpsTimer);
			managed.fpsTimer = null;
		}

		for (const slot of managed.clients) {
			try {
				slot.ws.close(1000, "Stream stopped");
			} catch {
				// ignore
			}
		}

		managed.clients.clear();

		if (managed.active) {
			await managed.active.stop().catch(() => {});
			managed.active = null;
		}
	}
}
