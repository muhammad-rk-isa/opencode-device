import fsp from "node:fs/promises";
import path from "node:path";

import {
	buildAgentDeviceSessionName,
	closeAgentDeviceSession,
	ensureAgentDeviceStateDir,
	resolveAgentDeviceBin,
} from "./agent-device";
import { DeviceBridgeServer } from "./bridge-server";
import { AndroidDeviceDriver } from "./drivers/android/scrcpy-driver";
import { IosDeviceDriver } from "./drivers/ios/serve-sim-driver";
import {
	checkPrerequisites,
	ensurePrivateDir,
	getBaseDir,
	getScreenshotsDir,
	getSettingsPath,
} from "./drivers/toolchain";
import type { DeviceDriver } from "./drivers/types";
import type {
	AccessibilitySnapshot,
	BootingDevice,
	ButtonName,
	DeviceActionPayload,
	DeviceDetail,
	DeviceHostStatusKind,
	DevicePlatform,
	DeviceScreenshotResult,
	DeviceServiceState,
	DeviceSession,
	DeviceSettings,
	DeviceSummary,
} from "./types";

const DEFAULT_SETTINGS: DeviceSettings = {
	enableDeviceSupport: true,
	enableAgentDeviceAccess: true,
	autoShowFloatingPreview: false,
	maxFps: 60,
	maxDimension: 1080,
};

export interface DevicePoolListener {
	onStateChanged?: (state: DeviceServiceState) => void;
	onSessionOpened?: (session: DeviceSession) => void;
	onSessionClosed?: (
		sessionId: string,
		hostId: string,
		deviceId: string
	) => void;
}

const POOL_SYMBOL = Symbol.for("opencode-device.shared-pool.v2");

export class DevicePool {
	private readonly androidDriver = new AndroidDeviceDriver();
	private readonly iosDriver = new IosDeviceDriver();
	public readonly bridge: DeviceBridgeServer;

	private settings: DeviceSettings = { ...DEFAULT_SETTINGS };
	private hostStatus: DeviceHostStatusKind = "idle";
	private readonly hostStatusDetail?: string;
	private devices: DeviceSummary[] = [];
	private sessions: DeviceSession[] = [];
	private bootingDevices: BootingDevice[] = [];
	private revision = 1;
	private refCount = 0;
	private initPromise: Promise<void> | null = null;
	private readonly listeners = new Set<DevicePoolListener>();
	private readonly inFlightBoots = new Map<string, Promise<string>>();

	constructor() {
		this.bridge = new DeviceBridgeServer((hostId, deviceId) => {
			const dev = this.findDevice(hostId, deviceId);

			if (!dev || !dev.booted) {
				return null;
			}

			return {
				device: dev,
				driver: this.getDriver(dev.platform),
				maxFps: this.settings.maxFps,
				maxDimension: this.settings.maxDimension,
			};
		});
	}

	public static acquire(): DevicePool {
		const g = globalThis as Record<symbol, DevicePool | undefined>;
		let pool = g[POOL_SYMBOL];

		if (!pool) {
			pool = new DevicePool();
			g[POOL_SYMBOL] = pool;
		}

		pool.refCount++;

		return pool;
	}

	public async release(): Promise<void> {
		this.refCount = Math.max(0, this.refCount - 1);

		if (this.refCount === 0) {
			await this.dispose();
			const g = globalThis as Record<symbol, DevicePool | undefined>;
			delete g[POOL_SYMBOL];
		}
	}

	public getDriver(platform: DevicePlatform): DeviceDriver {
		return platform === "ios" ? this.iosDriver : this.androidDriver;
	}

	public subscribe(listener: DevicePoolListener): () => void {
		this.listeners.add(listener);

		return () => this.listeners.delete(listener);
	}

	public async init(): Promise<void> {
		if (this.initPromise) {
			return this.initPromise;
		}

		this.initPromise = (async () => {
			await ensurePrivateDir(getBaseDir());
			await ensureAgentDeviceStateDir();
			await this.loadSettings();
			await this.bridge.start();

			if (this.settings.enableDeviceSupport) {
				this.hostStatus = "ready";
				await this.refreshDevices().catch(() => {});
			} else {
				this.hostStatus = "disabled";
			}

			this.emitState();
		})().catch((error) => {
			this.initPromise = null;
			throw error;
		});

		return this.initPromise;
	}

	private async loadSettings(): Promise<void> {
		try {
			const raw = await fsp.readFile(getSettingsPath(), "utf-8");
			const parsed = JSON.parse(raw) as Partial<DeviceSettings>;
			this.settings = { ...DEFAULT_SETTINGS, ...parsed };
		} catch {
			this.settings = { ...DEFAULT_SETTINGS };
		}
	}

	private async saveSettings(): Promise<void> {
		await ensurePrivateDir(getBaseDir());
		await fsp.writeFile(
			getSettingsPath(),
			`${JSON.stringify(this.settings, null, 2)}\n`,
			"utf-8"
		);
	}

	private emitState(): void {
		this.revision++;
		const state = this.getState();

		for (const l of this.listeners) {
			l.onStateChanged?.(state);
		}
	}

	public getSettings(): DeviceSettings {
		return { ...this.settings };
	}

	public getState(): DeviceServiceState {
		return {
			hostStatus: this.hostStatus,
			hostStatusDetail: this.hostStatusDetail,
			devices: [...this.devices],
			sessions: [...this.sessions],
			bootingDevices: [...this.bootingDevices],
			deviceSupportEnabled: this.settings.enableDeviceSupport,
			agentAccessEnabled: this.settings.enableAgentDeviceAccess,
			autoShowFloatingPreview: this.settings.autoShowFloatingPreview,
			maxFps: this.settings.maxFps,
			bridgeWsUrl: this.bridge.wsUrl,
			bridgeToken: this.bridge.token,
			prerequisites: {
				...checkPrerequisites(),
				agentDeviceAvailable: Boolean(resolveAgentDeviceBin()),
			},
			revision: this.revision,
		};
	}

	public async configure(
		patch: Partial<DeviceSettings>
	): Promise<DeviceServiceState> {
		const prevFps = this.settings.maxFps;
		const prevDim = this.settings.maxDimension;
		const normalized: Partial<DeviceSettings> = { ...patch };

		if (
			typeof normalized.maxFps === "number" &&
			Number.isFinite(normalized.maxFps)
		) {
			normalized.maxFps = Math.max(
				5,
				Math.min(120, Math.round(normalized.maxFps))
			);
		}

		if (
			typeof normalized.maxDimension === "number" &&
			Number.isFinite(normalized.maxDimension)
		) {
			normalized.maxDimension = Math.max(
				480,
				Math.min(1920, Math.round(normalized.maxDimension))
			);
		}

		this.settings = { ...this.settings, ...normalized };
		await this.saveSettings();

		if (this.settings.enableDeviceSupport) {
			this.hostStatus = "ready";
			await this.refreshDevices().catch(() => {});
		} else {
			this.hostStatus = "disabled";
		}

		if (
			this.settings.maxFps !== prevFps ||
			this.settings.maxDimension !== prevDim
		) {
			await this.bridge.restartAllStreams();
		}

		this.emitState();

		return this.getState();
	}

	public async refreshDevices(): Promise<DeviceSummary[]> {
		const [androidDevices, iosDevices] = await Promise.all([
			this.androidDriver.listDevices("local").catch(() => []),
			this.iosDriver.listDevices("local").catch(() => []),
		]);

		this.devices = [...iosDevices, ...androidDevices];
		this.emitState();

		return this.devices;
	}

	public findDevice(
		hostId: string,
		deviceId: string
	): DeviceSummary | undefined {
		const byId = this.devices.find(
			(d) => d.hostId === hostId && d.id === deviceId
		);

		if (byId) {
			return byId;
		}

		return (
			this.devices.find(
				(d) => d.hostId === hostId && d.name === deviceId && d.booted
			) ?? this.devices.find((d) => d.hostId === hostId && d.name === deviceId)
		);
	}

	public async openDevice(params: {
		sessionId: string;
		hostId?: string;
		deviceId?: string;
		platform?: DevicePlatform;
		boot?: boolean;
		openedByAgent?: boolean;
	}): Promise<{ device: DeviceSummary; session: DeviceSession }> {
		if (!this.settings.enableDeviceSupport) {
			throw new Error("Device support is disabled in Settings > Devices.");
		}

		// Always refresh before resolving/booting so externally-started emulators are detected and reused.
		await this.refreshDevices();

		const hostId = params.hostId ?? "local";
		let target: DeviceSummary | undefined;

		if (params.deviceId) {
			target = this.findDevice(hostId, params.deviceId);
		} else if (params.platform) {
			target =
				this.devices.find(
					(d) =>
						d.hostId === hostId && d.platform === params.platform && d.booted
				) ??
				this.devices.find(
					(d) => d.hostId === hostId && d.platform === params.platform
				);
		} else {
			target =
				this.devices.find((d) => d.hostId === hostId && d.booted) ??
				this.devices.find((d) => d.hostId === hostId);
		}

		if (!target) {
			throw new Error(
				params.deviceId
					? `Device "${params.deviceId}" not found.`
					: "No simulators, emulators, or connected Android devices found."
			);
		}

		const shouldBoot = params.boot ?? true;
		let resolvedId = target.id;

		if (!target.booted) {
			if (!shouldBoot) {
				throw new Error(`Device "${target.name}" is stopped and boot=false.`);
			}

			const bootKey = `${target.hostId}::${target.id}`;
			let bootPromise = this.inFlightBoots.get(bootKey);

			if (!bootPromise) {
				const bootTarget = target;
				this.bootingDevices.push({
					sessionId: params.sessionId,
					hostId: bootTarget.hostId,
					deviceId: bootTarget.id,
					name: bootTarget.name,
					platform: bootTarget.platform,
				});
				this.emitState();

				bootPromise = (async () => {
					try {
						const serial = await this.getDriver(bootTarget.platform).bootDevice(
							bootTarget
						);

						await this.refreshDevices();

						return serial;
					} finally {
						this.inFlightBoots.delete(bootKey);
						this.bootingDevices = this.bootingDevices.filter(
							(b) =>
								!(
									b.hostId === bootTarget.hostId && b.deviceId === bootTarget.id
								)
						);
						this.emitState();
					}
				})();
				this.inFlightBoots.set(bootKey, bootPromise);
			}

			resolvedId = await bootPromise;
		}

		const updated = this.findDevice(hostId, resolvedId) ?? {
			...target,
			id: resolvedId,
			booted: true,
		};

		let session = this.sessions.find(
			(s) =>
				s.sessionId === params.sessionId &&
				s.hostId === updated.hostId &&
				s.deviceId === updated.id
		);

		const isNew = !session;

		if (!session) {
			session = {
				sessionId: params.sessionId,
				hostId: updated.hostId,
				deviceId: updated.id,
				platform: updated.platform,
				name: updated.name,
				openedAt: Date.now(),
				openedByAgent: Boolean(params.openedByAgent),
				agentDeviceSession: buildAgentDeviceSessionName(
					params.sessionId,
					updated.hostId,
					updated.id
				),
			};
			this.sessions.push(session);
		} else if (!session.agentDeviceSession) {
			session.agentDeviceSession = buildAgentDeviceSessionName(
				params.sessionId,
				updated.hostId,
				updated.id
			);
		}

		this.emitState();

		if (isNew || params.openedByAgent) {
			for (const l of this.listeners) {
				l.onSessionOpened?.(session);
			}
		}

		return { device: updated, session };
	}

	public async closeDevice(params: {
		sessionId?: string;
		hostId?: string;
		deviceId?: string;
		shutdown?: boolean;
	}): Promise<void> {
		const matched = this.sessions.filter((s) => {
			if (params.sessionId && s.sessionId !== params.sessionId) {
				return false;
			}

			if (params.hostId && s.hostId !== params.hostId) {
				return false;
			}

			if (params.deviceId && s.deviceId !== params.deviceId) {
				return false;
			}

			return true;
		});

		for (const s of matched) {
			this.sessions = this.sessions.filter((x) => x !== s);

			if (s.agentDeviceSession) {
				await closeAgentDeviceSession(s.agentDeviceSession).catch(() => {});
			}

			for (const l of this.listeners) {
				l.onSessionClosed?.(s.sessionId, s.hostId, s.deviceId);
			}

			const stillUsed = this.sessions.some(
				(x) => x.hostId === s.hostId && x.deviceId === s.deviceId
			);

			if (!stillUsed) {
				await this.bridge.stopDeviceStream(s.hostId, s.deviceId);

				if (params.shutdown) {
					await this.shutdownDevice(s.hostId, s.deviceId).catch(() => {});
				}
			}
		}

		this.emitState();
	}

	public async shutdownDevice(hostId: string, deviceId: string): Promise<void> {
		const dev = this.findDevice(hostId, deviceId);

		if (!dev) {
			return;
		}

		const activeSessions = this.sessions.filter(
			(s) => s.hostId === hostId && s.deviceId === deviceId
		);

		for (const s of activeSessions) {
			if (s.agentDeviceSession) {
				await closeAgentDeviceSession(s.agentDeviceSession).catch(() => {});
			}
		}

		await this.bridge.stopDeviceStream(hostId, deviceId);
		await this.getDriver(dev.platform).shutdownDevice(dev);
		await this.refreshDevices();
	}

	public async stopAllDevices(): Promise<void> {
		const virtualBooted = this.devices.filter((d) => d.booted && !d.physical);

		for (const dev of virtualBooted) {
			await this.shutdownDevice(dev.hostId, dev.id).catch(() => {});
		}
	}

	public async getDeviceDetail(
		hostId: string,
		deviceId: string
	): Promise<DeviceDetail> {
		const dev = this.findDevice(hostId, deviceId);

		if (!dev) {
			throw new Error(`Device "${deviceId}" not found.`);
		}

		return await this.getDriver(dev.platform).getDetail(dev);
	}

	public async performAction(
		hostId: string,
		deviceId: string,
		action: DeviceActionPayload
	): Promise<DeviceDetail> {
		const dev = this.findDevice(hostId, deviceId);

		if (!dev) {
			throw new Error(`Device "${deviceId}" not found.`);
		}

		return await this.getDriver(dev.platform).performAction(dev, action);
	}

	public async getAccessibility(
		hostId: string,
		deviceId: string
	): Promise<AccessibilitySnapshot> {
		const dev = this.findDevice(hostId, deviceId);

		if (!dev) {
			throw new Error(`Device "${deviceId}" not found.`);
		}

		return await this.getDriver(dev.platform).getAccessibility(dev);
	}

	public async screenshot(
		hostId: string,
		deviceId: string,
		saveToDisk = false
	): Promise<DeviceScreenshotResult> {
		const dev = this.findDevice(hostId, deviceId);

		if (!dev) {
			throw new Error(`Device "${deviceId}" not found.`);
		}

		const res = await this.getDriver(dev.platform).screenshot(dev);

		if (saveToDisk) {
			const dir = getScreenshotsDir();
			await ensurePrivateDir(dir);
			const safeId = deviceId.replaceAll(/[^a-zA-Z0-9._-]/g, "_");
			const filePath = path.join(dir, `${safeId}-${Date.now()}.png`);
			await fsp.writeFile(filePath, Buffer.from(res.data, "base64"));
			res.savedPath = filePath;
		}

		return res;
	}

	public async tap(
		hostId: string,
		deviceId: string,
		nx: number,
		ny: number
	): Promise<void> {
		const active = this.bridge.getActiveStream(hostId, deviceId);

		if (active) {
			active.sendTouch({ phase: "down", nx, ny });
			await new Promise((r) => setTimeout(r, 40));
			active.sendTouch({ phase: "up", nx, ny });

			return;
		}

		const dev = this.findDevice(hostId, deviceId);

		if (!dev) {
			throw new Error(`Device "${deviceId}" not found.`);
		}

		await this.getDriver(dev.platform).tap(dev, nx, ny);
	}

	public async swipe(
		hostId: string,
		deviceId: string,
		fromX: number,
		fromY: number,
		toX: number,
		toY: number,
		durationMs = 300
	): Promise<void> {
		const active = this.bridge.getActiveStream(hostId, deviceId);

		if (active) {
			const steps = 8;
			active.sendTouch({ phase: "down", nx: fromX, ny: fromY });

			for (let i = 1; i <= steps; i++) {
				await new Promise((r) =>
					setTimeout(r, Math.max(10, Math.round(durationMs / steps)))
				);
				const t = i / steps;
				active.sendTouch({
					phase: "move",
					nx: fromX + (toX - fromX) * t,
					ny: fromY + (toY - fromY) * t,
				});
			}

			active.sendTouch({ phase: "up", nx: toX, ny: toY });

			return;
		}

		const dev = this.findDevice(hostId, deviceId);

		if (!dev) {
			throw new Error(`Device "${deviceId}" not found.`);
		}

		await this.getDriver(dev.platform).swipe(
			dev,
			fromX,
			fromY,
			toX,
			toY,
			durationMs
		);
	}

	public async typeText(
		hostId: string,
		deviceId: string,
		text: string
	): Promise<void> {
		const active = this.bridge.getActiveStream(hostId, deviceId);

		if (active) {
			active.sendText(text);

			return;
		}

		const dev = this.findDevice(hostId, deviceId);

		if (!dev) {
			throw new Error(`Device "${deviceId}" not found.`);
		}

		await this.getDriver(dev.platform).typeText(dev, text);
	}

	public async pressButton(
		hostId: string,
		deviceId: string,
		button: ButtonName
	): Promise<void> {
		const active = this.bridge.getActiveStream(hostId, deviceId);

		if (active) {
			active.sendButton(button);

			return;
		}

		const dev = this.findDevice(hostId, deviceId);

		if (!dev) {
			throw new Error(`Device "${deviceId}" not found.`);
		}

		await this.getDriver(dev.platform).pressButton(dev, button);
	}

	public async dispose(): Promise<void> {
		const sessions = [...this.sessions];
		this.sessions = [];

		for (const s of sessions) {
			if (s.agentDeviceSession) {
				await closeAgentDeviceSession(s.agentDeviceSession).catch(() => {});
			}
		}

		await this.bridge.stop();
		await this.androidDriver.dispose();
		await this.iosDriver.dispose();
		this.initPromise = null;
	}
}
