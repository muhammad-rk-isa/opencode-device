import { spawn } from "node:child_process";

import type {
	AccessibilityNode,
	AccessibilitySnapshot,
	DeviceActionPayload,
	DeviceDetail,
	DeviceOrientation,
	DeviceScreenshotResult,
	DeviceSummary,
} from "../../types";
import { parsePngDimensions } from "../jpeg-parser";
import { buildDeviceEnv, execBuffer, execText } from "../toolchain";

const ANDROID_PERMISSION_MAP: Record<string, string[]> = {
	camera: ["android.permission.CAMERA"],
	microphone: ["android.permission.RECORD_AUDIO"],
	photos: [
		"android.permission.READ_MEDIA_IMAGES",
		"android.permission.READ_EXTERNAL_STORAGE",
	],
	contacts: [
		"android.permission.READ_CONTACTS",
		"android.permission.WRITE_CONTACTS",
	],
	calendar: [
		"android.permission.READ_CALENDAR",
		"android.permission.WRITE_CALENDAR",
	],
	location: [
		"android.permission.ACCESS_FINE_LOCATION",
		"android.permission.ACCESS_COARSE_LOCATION",
	],
	notifications: ["android.permission.POST_NOTIFICATIONS"],
	motion: ["android.permission.ACTIVITY_RECOGNITION"],
};

const MIN_EMULATOR_PORT = 5554;
const MAX_EMULATOR_PORT = 5682;

export function parseEmuAvdName(stdout: string): string | null {
	for (const raw of stdout.split(/\r?\n/)) {
		const line = raw.trim();

		if (!line || line === "OK" || line.startsWith("KO")) {
			continue;
		}

		return line;
	}

	return null;
}

export function pickFreeEmulatorPort(adbDevicesOutput: string): number {
	const used = new Set<number>();

	for (const line of adbDevicesOutput.split(/\r?\n/).slice(1)) {
		const m = /^emulator-(\d+)\b/.exec(line.trim());

		if (m) {
			used.add(Number(m[1]));
		}
	}

	for (let port = MIN_EMULATOR_PORT; port <= MAX_EMULATOR_PORT; port += 2) {
		if (!used.has(port)) {
			return port;
		}
	}

	throw new Error(
		`No free Android emulator console port available in range ${MIN_EMULATOR_PORT}-${MAX_EMULATOR_PORT}.`
	);
}

export function buildEmulatorArgs(
	avdName: string,
	port: number,
	platform: NodeJS.Platform = process.platform,
	extraArgsEnv: string | undefined = process.env
		.OPENCODE_DEVICE_EMULATOR_EXTRA_ARGS
): string[] {
	// Headless `-gpu auto` selects software rendering on macOS/Windows even with a host GPU.
	const gpu = platform === "darwin" || platform === "win32" ? "host" : "auto";

	const args = [
		"-avd",
		avdName,
		"-no-audio",
		"-no-window",
		"-no-metrics",
		"-gpu",
		gpu,
		"-no-snapshot-save",
		"-no-boot-anim",
		"-port",
		String(port),
	];

	if (extraArgsEnv) {
		const extra = extraArgsEnv.trim().split(/\s+/).filter(Boolean);
		args.push(...extra);
	}

	return args;
}

async function resolveRunningAvdName(serial: string): Promise<string | null> {
	const avdRes = await execText(
		"adb",
		["-s", serial, "emu", "avd", "name"],
		4000
	).catch(() => null);

	const fromEmu = avdRes ? parseEmuAvdName(avdRes.stdout) : null;

	if (fromEmu) {
		return fromEmu;
	}

	const propRes = await execText(
		"adb",
		["-s", serial, "shell", "getprop", "ro.boot.qemu.avd_name"],
		4000
	).catch(() => null);

	const fromProp = propRes?.code === 0 ? propRes.stdout.trim() : "";

	return fromProp || null;
}

async function findRunningOrBootingEmulator(
	avdNames: string[]
): Promise<string | null> {
	const targets = new Set(avdNames.filter(Boolean));

	if (targets.size === 0) {
		return null;
	}

	const adbRes = await execText("adb", ["devices", "-l"], 8000).catch(
		() => null
	);

	if (!adbRes || adbRes.code !== 0) {
		return null;
	}

	for (const line of adbRes.stdout.split(/\r?\n/).slice(1)) {
		const trimmed = line.trim();

		if (!trimmed) {
			continue;
		}

		const serial = trimmed.split(/\s+/)[0];

		if (!serial || !serial.startsWith("emulator-")) {
			continue;
		}

		const avdName = await resolveRunningAvdName(serial);

		if (avdName && targets.has(avdName)) {
			return serial;
		}
	}

	return null;
}

function stopSpawnedPid(pid: number | undefined): void {
	if (!pid) {
		return;
	}

	try {
		process.kill(pid, "SIGTERM");
	} catch {
		// Process may have already exited
	}
}

async function waitForEmulatorBootCompleted(
	serial: string,
	deadline: number
): Promise<boolean> {
	while (Date.now() < deadline) {
		const prop = await execText(
			"adb",
			["-s", serial, "shell", "getprop", "sys.boot_completed"],
			4000
		).catch(() => null);

		if (prop?.stdout.trim() === "1") {
			return true;
		}

		await new Promise((r) => setTimeout(r, 1500));
	}

	return false;
}

export async function listAndroidDevices(
	hostId = "local"
): Promise<DeviceSummary[]> {
	const devices: DeviceSummary[] = [];
	const runningAvdNames = new Set<string>();

	// 1. Enumerate online ADB devices (emulators + physical devices)
	try {
		const adbRes = await execText("adb", ["devices", "-l"], 8000);

		if (adbRes.code === 0) {
			const lines = adbRes.stdout.split(/\r?\n/).slice(1);

			for (const line of lines) {
				const trimmed = line.trim();

				if (!trimmed) {
					continue;
				}

				const parts = trimmed.split(/\s+/);
				const serial = parts[0];
				const state = parts[1];

				if (!serial || state !== "device") {
					continue;
				}

				const isEmulator = serial.startsWith("emulator-");
				let avdName: string | null = null;

				if (isEmulator) {
					avdName = await resolveRunningAvdName(serial);

					if (avdName) {
						runningAvdNames.add(avdName);
					}
				}

				const relRes = await execText(
					"adb",
					["-s", serial, "shell", "getprop", "ro.build.version.release"],
					4000
				).catch(() => null);

				if (isEmulator && !avdName && (!relRes || relRes.code !== 0)) {
					// Emulator is mid-shutdown or unresponsive; avoid showing a ghost "sdk gphone64" entry.
					continue;
				}

				const modelMatch = /model:(\S+)/.exec(trimmed);

				const displayName =
					avdName ?? modelMatch?.[1]?.replaceAll("_", " ") ?? serial;

				const version =
					relRes?.code === 0 && relRes.stdout
						? `Android ${relRes.stdout}`
						: "Android";

				devices.push({
					hostId,
					id: serial,
					platform: "android",
					name: displayName,
					version,
					booted: true,
					physical: !isEmulator,
				});
			}
		}
	} catch {
		// adb not installed
	}

	// 2. Enumerate stopped AVDs via `emulator -list-avds`
	try {
		const avdRes = await execText("emulator", ["-list-avds"], 8000);

		if (avdRes.code === 0) {
			for (const raw of avdRes.stdout.split(/\r?\n/)) {
				const avd = raw.trim();

				if (!avd || runningAvdNames.has(avd)) {
					continue;
				}

				devices.push({
					hostId,
					id: avd,
					platform: "android",
					name: avd,
					version: "Android AVD",
					booted: false,
					physical: false,
				});
			}
		}
	} catch {
		// emulator binary not installed
	}

	return devices;
}

export async function bootAndroidAvd(device: DeviceSummary): Promise<string> {
	if (device.booted) {
		return device.id;
	}

	const deadline = Date.now() + 180_000;

	// Reuse an already-running or currently-booting instance of this AVD instead of spawning a duplicate.
	const existingSerial = await findRunningOrBootingEmulator([
		device.id,
		device.name,
	]);

	if (existingSerial) {
		const ready = await waitForEmulatorBootCompleted(existingSerial, deadline);

		if (ready) {
			return existingSerial;
		}

		throw new Error(
			`Timed out waiting for Android AVD "${device.name}" (${existingSerial}) to boot`
		);
	}

	// Allocate an explicit free even console port (scanning online and offline/booting emulators).
	const adbRes = await execText("adb", ["devices", "-l"], 8000).catch(
		() => null
	);

	const port = pickFreeEmulatorPort(adbRes?.code === 0 ? adbRes.stdout : "");
	const expectedSerial = `emulator-${port}`;

	const child = spawn("emulator", buildEmulatorArgs(device.id, port), {
		env: buildDeviceEnv(),
		detached: true,
		stdio: "ignore",
	});

	const spawnedPid = child.pid;
	child.unref();

	let matchedOwnAvd = false;

	while (Date.now() < deadline) {
		const runningAvd = await resolveRunningAvdName(expectedSerial);

		if (runningAvd !== null) {
			if (runningAvd !== device.id && runningAvd !== device.name) {
				// Another emulator already held this console port; stop our spawned process so it does not linger.
				stopSpawnedPid(spawnedPid);
				throw new Error(
					`"${runningAvd}" is already running on ${expectedSerial}, so "${device.name}" could not start on that port.`
				);
			}

			matchedOwnAvd = true;
		}

		const prop = await execText(
			"adb",
			["-s", expectedSerial, "shell", "getprop", "sys.boot_completed"],
			4000
		).catch(() => null);

		if (prop?.stdout.trim() === "1") {
			if (!matchedOwnAvd) {
				const verifiedAvd = await resolveRunningAvdName(expectedSerial);

				if (
					verifiedAvd !== null &&
					verifiedAvd !== device.id &&
					verifiedAvd !== device.name
				) {
					stopSpawnedPid(spawnedPid);
					throw new Error(
						`"${verifiedAvd}" is already running on ${expectedSerial}, so "${device.name}" could not start on that port.`
					);
				}
			}

			return expectedSerial;
		}

		await new Promise((r) => setTimeout(r, 1500));
	}

	// Clean up our spawned emulator so a failed boot does not leave an orphan holding the AVD lock.
	stopSpawnedPid(spawnedPid);

	if (matchedOwnAvd) {
		await execText("adb", ["-s", expectedSerial, "emu", "kill"], 10_000).catch(
			() => {}
		);
	}

	throw new Error(`Timed out waiting for Android AVD "${device.name}" to boot`);
}

export function isSerialInAdbOutput(
	adbDevicesOutput: string,
	serial: string
): boolean {
	for (const line of adbDevicesOutput.split(/\r?\n/).slice(1)) {
		const first = line.trim().split(/\s+/)[0];

		if (first === serial) {
			return true;
		}
	}

	return false;
}

async function waitForEmulatorExit(
	serial: string,
	timeoutMs = 20_000
): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		const adbRes = await execText("adb", ["devices"], 4000).catch(() => null);

		if (
			adbRes &&
			adbRes.code === 0 &&
			!isSerialInAdbOutput(adbRes.stdout, serial)
		) {
			return true;
		}

		await new Promise((r) => setTimeout(r, 250));
	}

	return false;
}

export async function shutdownAndroidDevice(
	device: DeviceSummary
): Promise<void> {
	if (device.physical) {
		throw new Error("Cannot power off a physical Android device.");
	}

	if (device.id.startsWith("emulator-")) {
		await execText("adb", ["-s", device.id, "emu", "kill"], 15_000).catch(
			() => {}
		);
		await waitForEmulatorExit(device.id, 20_000);
	}
}

export async function takeAndroidScreenshot(
	serial: string
): Promise<DeviceScreenshotResult> {
	const buf = await execBuffer(
		"adb",
		["-s", serial, "exec-out", "screencap", "-p"],
		20_000
	);

	const dims = parsePngDimensions(buf);

	return {
		mimeType: "image/png",
		data: buf.toString("base64"),
		width: dims.width,
		height: dims.height,
	};
}

export async function getAndroidScreenSize(
	serial: string
): Promise<{ width: number; height: number }> {
	const res = await execText(
		"adb",
		["-s", serial, "shell", "wm", "size"],
		5000
	).catch(() => null);

	if (res?.code === 0) {
		// Prefer Override size if present, else Physical size
		const lines = res.stdout.split(/\r?\n/).reverse();

		for (const line of lines) {
			const m = /(\d+)\s*x\s*(\d+)/.exec(line);

			if (m) {
				return { width: Number(m[1]), height: Number(m[2]) };
			}
		}
	}

	return { width: 1080, height: 2400 };
}

export async function getAndroidDetail(
	device: DeviceSummary
): Promise<DeviceDetail> {
	const serial = device.id;

	const [nightRes, orientRes, focusRes, wifiRes] = await Promise.all([
		execText(
			"adb",
			["-s", serial, "shell", "cmd", "uimode", "night"],
			4000
		).catch(() => null),
		execText(
			"adb",
			["-s", serial, "shell", "settings", "get", "system", "user_rotation"],
			4000
		).catch(() => null),
		execText(
			"adb",
			["-s", serial, "shell", "dumpsys", "activity", "activities"],
			6000
		).catch(() => null),
		execText(
			"adb",
			["-s", serial, "shell", "settings", "get", "global", "wifi_on"],
			4000
		).catch(() => null),
	]);

	let appearance: "light" | "dark" = "light";

	if (nightRes?.stdout.toLowerCase().includes("yes")) {
		appearance = "dark";
	}

	const rotVal = Number.parseInt(orientRes?.stdout.trim() ?? "0", 10);

	const rotMap: Record<number, DeviceOrientation> = {
		0: "portrait",
		1: "landscape_left",
		2: "portrait_upside_down",
		3: "landscape_right",
	};

	let foregroundApp: string | null = null;

	if (focusRes?.stdout) {
		const m =
			/mResumedActivity:.*?\s([a-zA-Z0-9_.]+)\//.exec(focusRes.stdout) ??
			/topResumedActivity=.*?\s([a-zA-Z0-9_.]+)\//.exec(focusRes.stdout);

		if (m?.[1]) {
			foregroundApp = m[1];
		}
	}

	return {
		hostId: device.hostId,
		deviceId: device.id,
		platform: "android",
		appearance,
		orientation: rotMap[rotVal] ?? "portrait",
		networkEnabled: wifiRes?.stdout.trim() !== "0",
		foregroundApp,
	};
}

export async function performAndroidAction(
	device: DeviceSummary,
	action: DeviceActionPayload
): Promise<DeviceDetail> {
	const serial = device.id;

	switch (action.type) {
		case "setAppearance": {
			await execText(
				"adb",
				[
					"-s",
					serial,
					"shell",
					"cmd",
					"uimode",
					"night",
					action.value === "dark" ? "yes" : "no",
				],
				8000
			);
			break;
		}

		case "setOrientation": {
			const codeMap: Record<DeviceOrientation, string> = {
				portrait: "0",
				landscape_left: "1",
				portrait_upside_down: "2",
				landscape_right: "3",
			};

			await execText(
				"adb",
				[
					"-s",
					serial,
					"shell",
					"settings",
					"put",
					"system",
					"accelerometer_rotation",
					"0",
				],
				5000
			);
			await execText(
				"adb",
				[
					"-s",
					serial,
					"shell",
					"settings",
					"put",
					"system",
					"user_rotation",
					codeMap[action.value],
				],
				5000
			);
			break;
		}

		case "setNetwork": {
			const state = action.value ? "enable" : "disable";
			await execText(
				"adb",
				["-s", serial, "shell", "svc", "wifi", state],
				5000
			).catch(() => {});
			await execText(
				"adb",
				["-s", serial, "shell", "svc", "data", state],
				5000
			).catch(() => {});
			break;
		}

		case "setLocation": {
			await execText(
				"adb",
				[
					"-s",
					serial,
					"emu",
					"geo",
					"fix",
					String(action.longitude),
					String(action.latitude),
				],
				5000
			);
			break;
		}

		case "openUrl": {
			await execText(
				"adb",
				[
					"-s",
					serial,
					"shell",
					"am",
					"start",
					"-a",
					"android.intent.action.VIEW",
					"-d",
					action.url,
				],
				8000
			);
			break;
		}

		case "launchApp": {
			await execText(
				"adb",
				[
					"-s",
					serial,
					"shell",
					"monkey",
					"-p",
					action.appId,
					"-c",
					"android.intent.category.LAUNCHER",
					"1",
				],
				8000
			);
			break;
		}

		case "terminateApp": {
			await execText(
				"adb",
				["-s", serial, "shell", "am", "force-stop", action.appId],
				8000
			);
			break;
		}

		case "relaunchApp": {
			await execText(
				"adb",
				["-s", serial, "shell", "am", "force-stop", action.appId],
				8000
			);
			await execText(
				"adb",
				[
					"-s",
					serial,
					"shell",
					"monkey",
					"-p",
					action.appId,
					"-c",
					"android.intent.category.LAUNCHER",
					"1",
				],
				8000
			);
			break;
		}

		case "setPermission": {
			const perms = ANDROID_PERMISSION_MAP[action.permission] ?? [
				action.permission,
			];

			const verb = action.action === "grant" ? "grant" : "revoke";

			for (const perm of perms) {
				await execText(
					"adb",
					["-s", serial, "shell", "pm", verb, action.appId, perm],
					5000
				).catch(() => {});
			}

			break;
		}

		case "clearLocation":
		case "sendPush": {
			break;
		}
	}

	return await getAndroidDetail(device);
}

export async function getAndroidAccessibility(
	device: DeviceSummary
): Promise<AccessibilitySnapshot> {
	const serial = device.id;
	const size = await getAndroidScreenSize(serial);

	const dump = await execText(
		"adb",
		["-s", serial, "exec-out", "uiautomator", "dump", "/dev/tty"],
		10_000
	).catch(() => null);

	const nodes: AccessibilityNode[] = [];

	if (dump?.stdout) {
		const regex = /<node\s+([^>]+)\/?>/g;
		let match: RegExpExecArray | null;

		while ((match = regex.exec(dump.stdout)) !== null && nodes.length < 150) {
			const attrs = match[1];
			const boundsMatch = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(attrs);

			if (!boundsMatch) {
				continue;
			}

			const x = Number(boundsMatch[1]);
			const y = Number(boundsMatch[2]);
			const right = Number(boundsMatch[3]);
			const bottom = Number(boundsMatch[4]);
			const width = right - x;
			const height = bottom - y;

			if (width <= 0 || height <= 0) {
				continue;
			}

			const textMatch = /text="([^"]*)"/.exec(attrs);
			const descMatch = /content-desc="([^"]*)"/.exec(attrs);
			const classMatch = /class="([^"]*)"/.exec(attrs);
			const clickable = attrs.includes('clickable="true"');
			const text = textMatch?.[1] || undefined;
			const label = descMatch?.[1] || text || undefined;

			if (!clickable && !label) {
				continue;
			}

			nodes.push({
				label,
				text,
				role: classMatch?.[1]?.split(".").pop(),
				frame: { x, y, width, height },
			});
		}
	}

	return { width: size.width, height: size.height, nodes };
}
