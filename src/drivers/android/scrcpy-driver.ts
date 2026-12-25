import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";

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
import { JpegStreamParser, parsePngDimensions } from "../jpeg-parser";
import { clamp01 } from "../orientation";
import {
	SCRCPY_VERSION,
	buildDeviceEnv,
	ensureScrcpyServerJar,
	execBuffer,
	execText,
	findFreePort,
	resolveBinary,
} from "../toolchain";
import type {
	ActiveDeviceStream,
	DeviceDriver,
	StreamCallbacks,
} from "../types";
import {
	bootAndroidAvd,
	getAndroidAccessibility,
	getAndroidDetail,
	getAndroidScreenSize,
	listAndroidDevices,
	performAndroidAction,
	shutdownAndroidDevice,
	takeAndroidScreenshot,
} from "./adb-discovery";
import {
	AKEY_EVENT_ACTION_DOWN,
	AKEY_EVENT_ACTION_UP,
	AMETA_ALT_ON,
	AMETA_CTRL_ON,
	AMETA_META_ON,
	AMETA_SHIFT_ON,
	AMOTION_EVENT_ACTION_DOWN,
	AMOTION_EVENT_ACTION_MOVE,
	AMOTION_EVENT_ACTION_UP,
	ANDROID_KEYCODE,
	SCRCPY_POINTER_ID_PINCH,
	SCRCPY_POINTER_ID_PRIMARY,
	encodeBackOrScreenOn,
	encodeKeycodeEvent,
	encodeRotateDevice,
	encodeScrollEvent,
	encodeSetClipboard,
	encodeTextEvent,
	encodeTouchEvent,
} from "./scrcpy-protocol";

const REMOTE_SERVER_PATH = "/data/local/tmp/scrcpy-server.jar";

/**
 * With `adb forward`, TCP `connect` succeeds immediately even before `scrcpy-server`
 * has bound `localabstract:scrcpy_<scid>`, and adb immediately closes the socket
 * with 0 bytes. In scrcpy `tunnel_forward=true`, the server writes 1 dummy byte (0x00)
 * on the video socket as soon as it accepts it, then waits for the control socket
 * before sending the 64-byte device name + 12-byte codec meta.
 */
async function connectScrcpyVideoDummyByte(
	port: number,
	isServerDead: () => string | null,
	timeoutMs = 12_000
): Promise<{ sock: net.Socket; initialData: Buffer }> {
	const deadline = Date.now() + timeoutMs;

	return new Promise((resolve, reject) => {
		const attempt = () => {
			const deadReason = isServerDead();

			if (deadReason !== null) {
				reject(new Error(deadReason));

				return;
			}

			const sock = net.createConnection({ host: "127.0.0.1", port });
			let settled = false;

			const retry = (errMsg: string) => {
				if (settled) {
					return;
				}

				settled = true;
				sock.destroy();

				if (Date.now() < deadline) {
					setTimeout(attempt, 150);
				} else {
					reject(new Error(errMsg));
				}
			};

			sock.once("connect", () => {
				sock.setNoDelay(true);
			});

			const onData = (chunk: Buffer) => {
				if (chunk.length > 0) {
					settled = true;
					sock.pause();
					sock.off("data", onData);
					sock.off("close", onClose);
					sock.off("error", onErr);
					resolve({ sock, initialData: chunk });
				}
			};

			const onClose = () => {
				retry("scrcpy video socket closed before dummy byte");
			};

			const onErr = (err: Error) => {
				retry(err.message);
			};

			sock.on("data", onData);
			sock.once("close", onClose);
			sock.once("error", onErr);
		};

		attempt();
	});
}

async function connectSocketWithRetry(
	port: number,
	timeoutMs = 10_000
): Promise<net.Socket> {
	const deadline = Date.now() + timeoutMs;

	return new Promise((resolve, reject) => {
		const attempt = () => {
			const sock = net.createConnection({ host: "127.0.0.1", port });

			const onErr = () => {
				sock.destroy();

				if (Date.now() < deadline) {
					setTimeout(attempt, 150);
				} else {
					reject(
						new Error(`Timed out connecting to scrcpy socket on port ${port}`)
					);
				}
			};

			sock.once("error", onErr);
			sock.once("connect", () => {
				sock.off("error", onErr);
				sock.setNoDelay(true);
				resolve(sock);
			});
		};

		attempt();
	});
}

class ScrcpyAndroidStream implements ActiveDeviceStream {
	public readonly deviceId: string;
	public readonly platform = "android" as const;

	private serverProc: ChildProcess | null = null;
	private ffmpegProc: ChildProcess | null = null;
	private videoSock: net.Socket | null = null;
	private controlSock: net.Socket | null = null;
	private localPort: number | null = null;
	private stopped = false;
	private screenWidth = 1080;
	private screenHeight = 2400;
	private orientation: DeviceOrientation = "portrait";
	private clipboardSeq = 1n;
	private pinchActive = false;
	private fallbackTimer: ReturnType<typeof setTimeout> | null = null;
	private useFallback = false;

	constructor(
		private readonly serial: string,
		private readonly opts: { maxFps: number; maxDimension: number },
		private readonly callbacks: StreamCallbacks
	) {
		this.deviceId = serial;
	}

	public async start(): Promise<void> {
		this.callbacks.onStatus({
			state: "connecting",
			detail: "Starting scrcpy-server…",
			inputReady: false,
			orientation: this.orientation,
			backend: "scrcpy",
		});

		const hasFfmpeg = Boolean(resolveBinary("ffmpeg"));

		if (hasFfmpeg) {
			try {
				await this.startScrcpy();

				return;
			} catch (error) {
				if (this.stopped) {
					return;
				}
				const msg = error instanceof Error ? error.message : String(error);
				await this.cleanupScrcpy();
				this.callbacks.onStatus({
					state: "reconnecting",
					detail: `scrcpy unavailable (${msg}); falling back to ADB capture…`,
					inputReady: true,
					orientation: this.orientation,
					backend: "adb-fallback",
				});
			}
		}

		await this.startAdbFallback();
	}

	private async startScrcpy(): Promise<void> {
		const jarPath = await ensureScrcpyServerJar();

		const pushRes = await execText(
			"adb",
			["-s", this.serial, "push", jarPath, REMOTE_SERVER_PATH],
			15_000
		);

		if (pushRes.code !== 0) {
			throw new Error(
				`adb push scrcpy-server failed: ${pushRes.stderr || pushRes.stdout}`
			);
		}

		const scid = (crypto.randomBytes(4).readUInt32BE(0) & 0x7f_ff_ff_ff)
			.toString(16)
			.padStart(8, "0");

		const localPort = await findFreePort();
		this.localPort = localPort;

		const fwdRes = await execText(
			"adb",
			[
				"-s",
				this.serial,
				"forward",
				`tcp:${localPort}`,
				`localabstract:scrcpy_${scid}`,
			],
			8000
		);

		if (fwdRes.code !== 0) {
			throw new Error(`adb forward failed: ${fwdRes.stderr || fwdRes.stdout}`);
		}

		const maxFps = Math.max(5, Math.min(120, this.opts.maxFps || 60));

		const maxDim = Math.max(
			480,
			Math.min(1920, this.opts.maxDimension || 1080)
		);

		const bitRate =
			maxFps > 60 ? 12_000_000 : maxFps > 30 ? 8_000_000 : 4_000_000;

		const serverArgs = [
			"-s",
			this.serial,
			"shell",
			`CLASSPATH=${REMOTE_SERVER_PATH}`,
			"app_process",
			"/",
			"com.genymobile.scrcpy.Server",
			SCRCPY_VERSION,
			`scid=${scid}`,
			"tunnel_forward=true",
			"audio=false",
			"video=true",
			"control=true",
			`max_size=${maxDim}`,
			`max_fps=${maxFps}`,
			`video_bit_rate=${bitRate}`,
			"send_device_meta=true",
			"send_frame_meta=true",
			"send_codec_meta=true",
			"raw_stream=false",
			"cleanup=false",
		];

		const proc = spawn("adb", serverArgs, {
			env: buildDeviceEnv(),
			stdio: ["ignore", "pipe", "pipe"],
		});

		this.serverProc = proc;

		let serverLog = "";
		proc.stdout?.on("data", (d: Buffer) => {
			serverLog = (serverLog + d.toString()).slice(-2000);
		});
		proc.stderr?.on("data", (d: Buffer) => {
			serverLog = (serverLog + d.toString()).slice(-2000);
		});

		// 1. Connect video socket and wait for 1-byte dummy handshake (retries while scrcpy-server boots)
		const { sock: videoSock, initialData } = await connectScrcpyVideoDummyByte(
			localPort,
			() =>
				proc.exitCode === null
					? null
					: `scrcpy-server exited (${proc.exitCode}): ${serverLog.trim()}`,
			12_000
		);

		this.videoSock = videoSock;

		// 2. Connect control socket (unblocks server to send 64B device name + 12B codec meta + H.264)
		const controlSock = await connectSocketWithRetry(localPort, 5000);
		this.controlSock = controlSock;

		// 3. Read remaining bytes to complete 77-byte header (1 dummy + 64 name + 12 codec meta)
		const headerBuf =
			initialData.length >= 77
				? initialData
				: await new Promise<Buffer>((resolve, reject) => {
						const chunks: Buffer[] = [initialData];
						let total = initialData.length;

						const timer = setTimeout(() => {
							cleanup();
							reject(
								new Error(
									`Timed out reading scrcpy header (${serverLog.trim()})`
								)
							);
						}, 8000);

						const cleanup = () => {
							clearTimeout(timer);
							videoSock.off("data", onData);
							videoSock.off("close", onClose);
							videoSock.off("error", onErr);
						};

						const onClose = () => {
							cleanup();
							reject(
								new Error(
									`scrcpy video socket closed during handshake (${serverLog.trim()})`
								)
							);
						};

						const onErr = (err: Error) => {
							cleanup();
							reject(err);
						};

						const onData = (chunk: Buffer) => {
							chunks.push(chunk);
							total += chunk.length;

							if (total >= 77) {
								cleanup();
								resolve(Buffer.concat(chunks));
							}
						};

						videoSock.on("data", onData);
						videoSock.once("close", onClose);
						videoSock.once("error", onErr);
						videoSock.resume();
					});

		videoSock.pause();

		const width = headerBuf.readUInt32BE(69);
		const height = headerBuf.readUInt32BE(73);

		if (width > 0 && height > 0) {
			this.screenWidth = width;
			this.screenHeight = height;
			this.orientation = width > height ? "landscape_left" : "portrait";
		}

		const ffmpeg = spawn(
			"ffmpeg",
			[
				"-hide_banner",
				"-loglevel",
				"error",
				"-fflags",
				"nobuffer",
				"-flags",
				"low_delay",
				"-threads",
				"1",
				"-probesize",
				"32768",
				"-analyzeduration",
				"0",
				"-f",
				"h264",
				"-i",
				"pipe:0",
				"-an",
				"-fps_mode",
				"passthrough",
				"-strict",
				"-1",
				"-f",
				"mjpeg",
				"-q:v",
				"5",
				"-flush_packets",
				"1",
				"pipe:1",
			],
			{
				env: buildDeviceEnv(),
				stdio: ["pipe", "pipe", "pipe"],
			}
		);

		this.ffmpegProc = ffmpeg;

		const parser = new JpegStreamParser((jpeg, w, h) => {
			if (this.stopped) {
				return;
			}

			if (w > 0 && h > 0) {
				this.screenWidth = w;
				this.screenHeight = h;
				this.orientation = w > h ? "landscape_left" : "portrait";
			}

			this.callbacks.onFrame({
				jpeg,
				width: this.screenWidth,
				height: this.screenHeight,
				orientation: this.orientation,
			});
		});

		ffmpeg.stdout?.on("data", (chunk: Buffer) => {
			parser.push(chunk);
		});

		// Parse scrcpy frame-meta envelopes ([u64BE pts][u32BE len][H.264 payload]) and append
		// an H.264 Access Unit Delimiter (AUD) after each frame so ffmpeg flushes immediately.
		const AUD = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0xf0]);

		let frameBuf: Buffer =
			headerBuf.length > 77
				? Buffer.from(headerBuf.subarray(77))
				: Buffer.alloc(0);

		let spsPps: Buffer | null = null;
		let seeded = false;

		const pumpFrames = () => {
			while (frameBuf.length >= 12) {
				const pts = frameBuf.readBigUInt64BE(0);
				const pktLen = frameBuf.readUInt32BE(8);

				if (frameBuf.length < 12 + pktLen) {
					break;
				}

				const payload = Buffer.from(frameBuf.subarray(12, 12 + pktLen));
				frameBuf = frameBuf.subarray(12 + pktLen);

				if (this.stopped || !ffmpeg.stdin?.writable) {
					continue;
				}

				const isConfig = (pts & (1n << 63n)) !== 0n;

				if (isConfig) {
					spsPps = payload;
					ffmpeg.stdin.write(payload);
				} else if (seeded) {
					ffmpeg.stdin.write(payload);
					ffmpeg.stdin.write(AUD);
				} else {
					seeded = true;
					// Seed initial keyframe twice with AUD so ffmpeg opens output immediately even on a static screen
					ffmpeg.stdin.write(payload);
					ffmpeg.stdin.write(AUD);

					if (spsPps) {
						ffmpeg.stdin.write(spsPps);
					}
					ffmpeg.stdin.write(payload);
					ffmpeg.stdin.write(AUD);
				}
			}
		};

		pumpFrames();
		videoSock.on("data", (chunk: Buffer) => {
			if (this.stopped) {
				return;
			}

			frameBuf =
				frameBuf.length === 0
					? Buffer.from(chunk)
					: Buffer.concat([frameBuf, chunk]);
			pumpFrames();
		});
		videoSock.resume();

		this.callbacks.onStatus({
			state: "streaming",
			inputReady: true,
			orientation: this.orientation,
			backend: "scrcpy",
		});

		let ffmpegErr = "";
		ffmpeg.stderr?.on("data", (d: Buffer) => {
			ffmpegErr = (ffmpegErr + d.toString()).slice(-1000);
		});
		ffmpeg.stdin?.on("error", () => {
			// ignore EPIPE if ffmpeg exits
		});
		ffmpeg.on("exit", (code) => {
			if (!this.stopped) {
				this.callbacks.onClose?.(
					`ffmpeg exited (${code})${ffmpegErr ? `: ${ffmpegErr.trim()}` : ""}`
				);
			}
		});

		videoSock.on("close", () => {
			if (!this.stopped) {
				this.callbacks.onClose?.("scrcpy video socket closed");
			}
		});

		proc.on("exit", (code) => {
			if (!this.stopped) {
				this.callbacks.onClose?.(`scrcpy-server exited (${code})`);
			}
		});
	}

	private async startAdbFallback(): Promise<void> {
		this.useFallback = true;
		const size = await getAndroidScreenSize(this.serial);
		this.screenWidth = size.width;
		this.screenHeight = size.height;
		this.orientation = size.width > size.height ? "landscape_left" : "portrait";

		this.callbacks.onStatus({
			state: "streaming",
			detail: "ADB screencap fallback mode",
			inputReady: true,
			orientation: this.orientation,
			backend: "adb-fallback",
		});

		const hasFfmpeg = Boolean(resolveBinary("ffmpeg"));

		const tick = async () => {
			if (this.stopped) {
				return;
			}

			try {
				const png = await execBuffer(
					"adb",
					["-s", this.serial, "exec-out", "screencap", "-p"],
					10_000
				);

				if (this.stopped) {
					return;
				}

				const dims = parsePngDimensions(png);

				if (dims.width > 0 && dims.height > 0) {
					this.screenWidth = dims.width;
					this.screenHeight = dims.height;
					this.orientation =
						dims.width > dims.height ? "landscape_left" : "portrait";
				}

				// Rune's Images.UpdateEncodedAsync decodes PNG directly too!
				// We can emit PNG bytes directly if ffmpeg isn't present.
				const payload = hasFfmpeg ? png : png;
				this.callbacks.onFrame({
					jpeg: payload,
					width: this.screenWidth,
					height: this.screenHeight,
					orientation: this.orientation,
				});
			} catch {
				// retry on next tick
			}

			if (!this.stopped) {
				this.fallbackTimer = setTimeout(tick, 100);
			}
		};

		tick();
	}

	private writeControl(buf: Buffer): boolean {
		if (
			!this.controlSock ||
			this.controlSock.destroyed ||
			!this.controlSock.writable
		) {
			return false;
		}

		try {
			this.controlSock.write(buf);

			return true;
		} catch {
			return false;
		}
	}

	public sendTouch(input: TouchInput): void {
		const action =
			input.phase === "down"
				? AMOTION_EVENT_ACTION_DOWN
				: input.phase === "up"
					? AMOTION_EVENT_ACTION_UP
					: AMOTION_EVENT_ACTION_MOVE;

		if (!this.useFallback && this.controlSock && !this.controlSock.destroyed) {
			this.writeControl(
				encodeTouchEvent({
					action,
					pointerId: SCRCPY_POINTER_ID_PRIMARY,
					nx: input.nx,
					ny: input.ny,
					screenWidth: this.screenWidth,
					screenHeight: this.screenHeight,
				})
			);

			// Alt+drag synthetic two-finger pinch mirrored across screen center (0.5, 0.5)
			if (input.alt || this.pinchActive) {
				const mirrorX = clamp01(1 - input.nx);
				const mirrorY = clamp01(1 - input.ny);

				if (input.phase === "down" && input.alt) {
					this.pinchActive = true;
				}

				if (this.pinchActive) {
					this.writeControl(
						encodeTouchEvent({
							action,
							pointerId: SCRCPY_POINTER_ID_PINCH,
							nx: mirrorX,
							ny: mirrorY,
							screenWidth: this.screenWidth,
							screenHeight: this.screenHeight,
						})
					);

					if (input.phase === "up") {
						this.pinchActive = false;
					}
				}
			}

			return;
		}

		// ADB fallback touch
		const x = Math.round(clamp01(input.nx) * (this.screenWidth - 1));
		const y = Math.round(clamp01(input.ny) * (this.screenHeight - 1));

		const verb =
			input.phase === "down" ? "DOWN" : input.phase === "up" ? "UP" : "MOVE";

		execText(
			"adb",
			[
				"-s",
				this.serial,
				"shell",
				"input",
				"motionevent",
				verb,
				String(x),
				String(y),
			],
			3000
		).catch(() => {});
	}

	public sendScroll(input: ScrollInput): void {
		if (!this.useFallback && this.controlSock && !this.controlSock.destroyed) {
			// Normalize pixel/point deltas into [-1, 1] scroll ticks
			const hscroll = Math.max(-1, Math.min(1, -input.dx / 120));
			const vscroll = Math.max(-1, Math.min(1, -input.dy / 120));
			this.writeControl(
				encodeScrollEvent({
					nx: input.nx,
					ny: input.ny,
					screenWidth: this.screenWidth,
					screenHeight: this.screenHeight,
					hscroll,
					vscroll,
				})
			);

			return;
		}

		// ADB fallback swipe
		const cx = Math.round(clamp01(input.nx) * (this.screenWidth - 1));
		const cy = Math.round(clamp01(input.ny) * (this.screenHeight - 1));

		const ty = Math.max(
			0,
			Math.min(this.screenHeight - 1, Math.round(cy - input.dy * 2))
		);

		execText(
			"adb",
			[
				"-s",
				this.serial,
				"shell",
				"input",
				"swipe",
				String(cx),
				String(cy),
				String(cx),
				String(ty),
				"120",
			],
			3000
		).catch(() => {});
	}

	public sendKey(input: KeyInput): void {
		const action =
			input.phase === "down" ? AKEY_EVENT_ACTION_DOWN : AKEY_EVENT_ACTION_UP;

		// Printable character on keydown -> INJECT_TEXT (handles symbols, unicode, shift cleanly)
		if (
			input.phase === "down" &&
			!input.ctrl &&
			!input.meta &&
			!input.mod &&
			!input.alt &&
			((input.text && input.text.length > 0) ||
				(input.key.length === 1 && input.key !== " "))
		) {
			const text = input.text && input.text.length > 0 ? input.text : input.key;

			if (!this.useFallback && this.writeControl(encodeTextEvent(text))) {
				return;
			}

			this.sendText(text);

			return;
		}

		const keycode = ANDROID_KEYCODE[input.key];

		if (keycode === undefined) {
			return;
		}

		let metastate = 0;

		if (input.shift) {
			metastate |= AMETA_SHIFT_ON;
		}

		if (input.alt) {
			metastate |= AMETA_ALT_ON;
		}

		if (input.ctrl) {
			metastate |= AMETA_CTRL_ON;
		}

		if (input.meta) {
			metastate |= AMETA_META_ON;
		}

		if (
			!this.useFallback &&
			this.writeControl(encodeKeycodeEvent({ action, keycode, metastate }))
		) {
			return;
		}

		if (input.phase === "down") {
			execText(
				"adb",
				["-s", this.serial, "shell", "input", "keyevent", String(keycode)],
				3000
			).catch(() => {});
		}
	}

	public sendText(text: string): void {
		if (!text) {
			return;
		}

		if (!this.useFallback && this.controlSock && !this.controlSock.destroyed) {
			// Use SET_CLIPBOARD with paste=true for multi-char / UTF-8 reliability
			if (text.length > 1 || /[^\u0020-\u007E]/.test(text)) {
				this.writeControl(encodeSetClipboard(this.clipboardSeq++, text, true));
			} else {
				this.writeControl(encodeTextEvent(text));
			}

			return;
		}

		const escaped = text
			.replaceAll(" ", "%s")
			.replaceAll(/(["'\\$&|;<>()`])/g, "\\$1");

		execText(
			"adb",
			["-s", this.serial, "shell", "input", "text", escaped],
			5000
		).catch(() => {});
	}

	public sendButton(button: ButtonName): void {
		if (
			button === "back" &&
			!this.useFallback &&
			this.controlSock &&
			!this.controlSock.destroyed
		) {
			this.writeControl(encodeBackOrScreenOn(AKEY_EVENT_ACTION_DOWN));
			this.writeControl(encodeBackOrScreenOn(AKEY_EVENT_ACTION_UP));

			return;
		}

		const map: Record<ButtonName, number> = {
			home: ANDROID_KEYCODE.Home,
			back: ANDROID_KEYCODE.Back,
			recents: ANDROID_KEYCODE.AppSwitch,
			app_switcher: ANDROID_KEYCODE.AppSwitch,
			power: ANDROID_KEYCODE.Power,
			volume_up: ANDROID_KEYCODE.VolumeUp,
			volume_down: ANDROID_KEYCODE.VolumeDown,
		};

		const keycode = map[button];

		if (keycode === undefined) {
			return;
		}

		if (!this.useFallback && this.controlSock && !this.controlSock.destroyed) {
			this.writeControl(
				encodeKeycodeEvent({ action: AKEY_EVENT_ACTION_DOWN, keycode })
			);
			this.writeControl(
				encodeKeycodeEvent({ action: AKEY_EVENT_ACTION_UP, keycode })
			);

			return;
		}

		execText(
			"adb",
			["-s", this.serial, "shell", "input", "keyevent", String(keycode)],
			4000
		).catch(() => {});
	}

	public rotate(): void {
		if (!this.useFallback && this.writeControl(encodeRotateDevice())) {
			return;
		}

		const next =
			this.orientation === "portrait" ? "landscape_left" : "portrait";

		this.orientation = next;
		performAndroidAction(
			{
				hostId: "local",
				id: this.serial,
				platform: "android",
				name: this.serial,
				version: "",
				booted: true,
				physical: false,
			},
			{ type: "setOrientation", value: next }
		).catch(() => {});
	}

	private async cleanupScrcpy(): Promise<void> {
		if (this.videoSock) {
			this.videoSock.destroy();
			this.videoSock = null;
		}

		if (this.controlSock) {
			this.controlSock.destroy();
			this.controlSock = null;
		}

		if (this.ffmpegProc) {
			try {
				this.ffmpegProc.kill("SIGTERM");
			} catch {
				// ignore
			}

			this.ffmpegProc = null;
		}

		if (this.serverProc) {
			try {
				this.serverProc.kill("SIGTERM");
			} catch {
				// ignore
			}

			this.serverProc = null;
		}

		if (this.localPort !== null) {
			const port = this.localPort;
			this.localPort = null;
			await execText(
				"adb",
				["-s", this.serial, "forward", "--remove", `tcp:${port}`],
				3000
			).catch(() => {});
		}
	}

	public async stop(): Promise<void> {
		this.stopped = true;

		if (this.fallbackTimer) {
			clearTimeout(this.fallbackTimer);
			this.fallbackTimer = null;
		}

		await this.cleanupScrcpy();
	}
}

export class AndroidDeviceDriver implements DeviceDriver {
	public readonly platform = "android" as const;

	public async listDevices(hostId: string): Promise<DeviceSummary[]> {
		return await listAndroidDevices(hostId);
	}

	public async bootDevice(device: DeviceSummary): Promise<string> {
		return await bootAndroidAvd(device);
	}

	public async shutdownDevice(device: DeviceSummary): Promise<void> {
		return await shutdownAndroidDevice(device);
	}

	public async startStream(
		device: DeviceSummary,
		opts: { maxFps: number; maxDimension: number },
		callbacks: StreamCallbacks
	): Promise<ActiveDeviceStream> {
		const stream = new ScrcpyAndroidStream(device.id, opts, callbacks);
		await stream.start();

		return stream;
	}

	public async screenshot(
		device: DeviceSummary
	): Promise<DeviceScreenshotResult> {
		return await takeAndroidScreenshot(device.id);
	}

	public async getDetail(device: DeviceSummary): Promise<DeviceDetail> {
		return await getAndroidDetail(device);
	}

	public async performAction(
		device: DeviceSummary,
		action: DeviceActionPayload
	): Promise<DeviceDetail> {
		return await performAndroidAction(device, action);
	}

	public async getAccessibility(
		device: DeviceSummary
	): Promise<AccessibilitySnapshot> {
		return await getAndroidAccessibility(device);
	}

	public async tap(
		device: DeviceSummary,
		nx: number,
		ny: number
	): Promise<void> {
		const size = await getAndroidScreenSize(device.id);
		const x = Math.round(clamp01(nx) * (size.width - 1));
		const y = Math.round(clamp01(ny) * (size.height - 1));
		await execText(
			"adb",
			["-s", device.id, "shell", "input", "tap", String(x), String(y)],
			5000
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
		const size = await getAndroidScreenSize(device.id);
		const x1 = Math.round(clamp01(fromX) * (size.width - 1));
		const y1 = Math.round(clamp01(fromY) * (size.height - 1));
		const x2 = Math.round(clamp01(toX) * (size.width - 1));
		const y2 = Math.round(clamp01(toY) * (size.height - 1));
		await execText(
			"adb",
			[
				"-s",
				device.id,
				"shell",
				"input",
				"swipe",
				String(x1),
				String(y1),
				String(x2),
				String(y2),
				String(Math.round(durationMs)),
			],
			6000
		);
	}

	public async typeText(device: DeviceSummary, text: string): Promise<void> {
		const escaped = text
			.replaceAll(" ", "%s")
			.replaceAll(/(["'\\$&|;<>()`])/g, "\\$1");

		await execText(
			"adb",
			["-s", device.id, "shell", "input", "text", escaped],
			8000
		);
	}

	public async pressButton(
		device: DeviceSummary,
		button: ButtonName
	): Promise<void> {
		const map: Record<ButtonName, number> = {
			home: ANDROID_KEYCODE.Home,
			back: ANDROID_KEYCODE.Back,
			recents: ANDROID_KEYCODE.AppSwitch,
			app_switcher: ANDROID_KEYCODE.AppSwitch,
			power: ANDROID_KEYCODE.Power,
			volume_up: ANDROID_KEYCODE.VolumeUp,
			volume_down: ANDROID_KEYCODE.VolumeDown,
		};

		const keycode = map[button];

		if (keycode !== undefined) {
			await execText(
				"adb",
				["-s", device.id, "shell", "input", "keyevent", String(keycode)],
				5000
			);
		}
	}

	public async dispose(): Promise<void> {
		// Individual streams are stopped by BridgeServer
	}
}
