import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
	DeviceActionPayload,
	DeviceDetail,
	DeviceScreenshotResult,
	DeviceSummary,
} from "../../types";
import { parsePngDimensions } from "../jpeg-parser";
import { execText } from "../toolchain";

interface SimctlDeviceRaw {
	udid?: string;
	name?: string;
	state?: string;
	isAvailable?: boolean;
}

export async function listIosSimulators(
	hostId = "local"
): Promise<DeviceSummary[]> {
	if (process.platform !== "darwin") {
		return [];
	}

	const res = await execText(
		"xcrun",
		["simctl", "list", "devices", "available", "-j"],
		12_000
	).catch(() => null);

	if (!res || res.code !== 0) {
		return [];
	}

	const devices: DeviceSummary[] = [];

	try {
		const parsed = JSON.parse(res.stdout) as {
			devices?: Record<string, SimctlDeviceRaw[]>;
		};

		for (const [runtime, list] of Object.entries(parsed.devices ?? {})) {
			if (!runtime.includes("iOS")) {
				continue;
			}

			const versionMatch = /iOS[-.](\d+)[-.](\d+)/.exec(runtime);

			const version = versionMatch
				? `iOS ${versionMatch[1]}.${versionMatch[2]}`
				: "iOS";

			for (const sim of list) {
				if (!sim.udid || sim.isAvailable === false) {
					continue;
				}

				devices.push({
					hostId,
					id: sim.udid,
					platform: "ios",
					name: sim.name ?? sim.udid,
					version,
					booted: sim.state?.toLowerCase() === "booted",
					physical: false,
				});
			}
		}
	} catch {
		// ignore malformed json
	}

	return devices;
}

export async function bootIosSimulator(udid: string): Promise<string> {
	await execText("xcrun", ["simctl", "boot", udid], 30_000).catch(() => {});
	await execText("xcrun", ["simctl", "bootstatus", udid, "-b"], 120_000);

	return udid;
}

export async function shutdownIosSimulator(udid: string): Promise<void> {
	await execText("xcrun", ["simctl", "shutdown", udid], 20_000).catch(() => {});
}

export async function takeIosScreenshot(
	udid: string
): Promise<DeviceScreenshotResult> {
	const tmpFile = path.join(
		os.tmpdir(),
		`opencode-ios-${udid}-${Date.now()}.png`
	);

	try {
		const res = await execText(
			"xcrun",
			["simctl", "io", udid, "screenshot", "--type=png", tmpFile],
			20_000
		);

		if (res.code !== 0) {
			throw new Error(`simctl screenshot failed: ${res.stderr || res.stdout}`);
		}

		const buf = await fsp.readFile(tmpFile);
		const dims = parsePngDimensions(buf);

		return {
			mimeType: "image/png",
			data: buf.toString("base64"),
			width: dims.width,
			height: dims.height,
		};
	} finally {
		await fsp.unlink(tmpFile).catch(() => {});
	}
}

export async function getIosDetail(
	device: DeviceSummary
): Promise<DeviceDetail> {
	const uiRes = await execText(
		"xcrun",
		["simctl", "ui", device.id, "appearance"],
		5000
	).catch(() => null);

	const appearance =
		uiRes?.stdout.trim().toLowerCase() === "dark" ? "dark" : "light";

	return {
		hostId: device.hostId,
		deviceId: device.id,
		platform: "ios",
		appearance,
		orientation: "portrait",
		networkEnabled: true,
		foregroundApp: null,
	};
}

export async function performIosAction(
	device: DeviceSummary,
	action: DeviceActionPayload
): Promise<DeviceDetail> {
	const udid = device.id;

	switch (action.type) {
		case "setAppearance": {
			await execText(
				"xcrun",
				["simctl", "ui", udid, "appearance", action.value],
				8000
			);
			break;
		}

		case "setLocation": {
			await execText(
				"xcrun",
				[
					"simctl",
					"location",
					udid,
					"set",
					`${action.latitude},${action.longitude}`,
				],
				8000
			);
			break;
		}

		case "clearLocation": {
			await execText("xcrun", ["simctl", "location", udid, "clear"], 8000);
			break;
		}

		case "openUrl": {
			await execText("xcrun", ["simctl", "openurl", udid, action.url], 8000);
			break;
		}

		case "launchApp": {
			await execText("xcrun", ["simctl", "launch", udid, action.appId], 10_000);
			break;
		}

		case "terminateApp": {
			await execText(
				"xcrun",
				["simctl", "terminate", udid, action.appId],
				8000
			);
			break;
		}

		case "relaunchApp": {
			await execText(
				"xcrun",
				["simctl", "terminate", udid, action.appId],
				8000
			).catch(() => {});
			await execText("xcrun", ["simctl", "launch", udid, action.appId], 10_000);
			break;
		}

		case "setPermission": {
			await execText(
				"xcrun",
				[
					"simctl",
					"privacy",
					udid,
					action.action,
					action.permission,
					action.appId,
				],
				8000
			);
			break;
		}

		case "sendPush": {
			const payloadFile = path.join(
				os.tmpdir(),
				`opencode-push-${Date.now()}.json`
			);

			try {
				await fsp.writeFile(
					payloadFile,
					JSON.stringify({ aps: { alert: action.alert, sound: "default" } }),
					"utf-8"
				);
				await execText(
					"xcrun",
					["simctl", "push", udid, action.appId, payloadFile],
					8000
				);
			} finally {
				await fsp.unlink(payloadFile).catch(() => {});
			}

			break;
		}

		case "setOrientation":
		case "setNetwork": {
			break;
		}
	}

	return await getIosDetail(device);
}
