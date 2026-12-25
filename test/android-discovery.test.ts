import { describe, expect, test } from "bun:test";

import {
	buildEmulatorArgs,
	isSerialInAdbOutput,
	parseEmuAvdName,
	pickFreeEmulatorPort,
} from "../src/drivers/android/adb-discovery";
import { DevicePool } from "../src/pool";
import type { DeviceSummary } from "../src/types";

describe("Android emulator helpers", () => {
	test("buildEmulatorArgs launches headless with explicit port and platform GPU", () => {
		const linuxArgs = buildEmulatorArgs("Pixel_8", 5554, "linux", undefined);
		expect(linuxArgs).toEqual([
			"-avd",
			"Pixel_8",
			"-no-audio",
			"-no-window",
			"-no-metrics",
			"-gpu",
			"auto",
			"-no-snapshot-save",
			"-no-boot-anim",
			"-port",
			"5554",
		]);

		const macArgs = buildEmulatorArgs("Pixel_8", 5556, "darwin", undefined);
		expect(macArgs).toContain("-no-window");
		expect(
			macArgs.slice(macArgs.indexOf("-gpu"), macArgs.indexOf("-gpu") + 2)
		).toEqual(["-gpu", "host"]);

		const withExtra = buildEmulatorArgs(
			"Pixel_8",
			5558,
			"linux",
			"-gpu swiftshader_indirect -memory 4096"
		);

		expect(withExtra.slice(-4)).toEqual([
			"-gpu",
			"swiftshader_indirect",
			"-memory",
			"4096",
		]);
	});

	test("parseEmuAvdName parses AVD name and ignores OK/KO lines", () => {
		expect(parseEmuAvdName("Pixel_8_API_35\r\nOK\r\n")).toBe("Pixel_8_API_35");
		expect(parseEmuAvdName("\nOK\nPixel_8\n")).toBe("Pixel_8");
		expect(parseEmuAvdName("KO: unknown command\n")).toBeNull();
		expect(parseEmuAvdName("OK\n")).toBeNull();
		expect(parseEmuAvdName("")).toBeNull();
	});

	test("pickFreeEmulatorPort skips online and offline/booting emulators", () => {
		const adbOut = [
			"List of devices attached",
			"emulator-5554          device product:sdk_gphone64_x86_64",
			"emulator-5556          offline",
			"R5CT123456A            device usb:1-1 model:SM_S911B",
			"",
		].join("\n");

		expect(pickFreeEmulatorPort(adbOut)).toBe(5558);
		expect(pickFreeEmulatorPort("List of devices attached\n")).toBe(5554);
	});

	test("isSerialInAdbOutput detects online and offline serials accurately", () => {
		const adbOut = [
			"List of devices attached",
			"emulator-5554\toffline",
			"R5CT123456A\tdevice",
			"",
		].join("\n");

		expect(isSerialInAdbOutput(adbOut, "emulator-5554")).toBe(true);
		expect(isSerialInAdbOutput(adbOut, "emulator-5556")).toBe(false);
		expect(
			isSerialInAdbOutput("List of devices attached\n", "emulator-5554")
		).toBe(false);
	});
});

describe("DevicePool.openDevice deduplication", () => {
	test("deduplicates concurrent boots for the same AVD", async () => {
		const pool = new DevicePool();
		let bootCalls = 0;
		let booted = false;

		const stoppedAvd: DeviceSummary = {
			hostId: "local",
			id: "Pixel_8",
			platform: "android",
			name: "Pixel_8",
			version: "Android AVD",
			booted: false,
			physical: false,
		};

		const runningEmu: DeviceSummary = {
			hostId: "local",
			id: "emulator-5554",
			platform: "android",
			name: "Pixel_8",
			version: "Android 15",
			booted: true,
			physical: false,
		};

		const androidDriver = pool.getDriver("android");
		const iosDriver = pool.getDriver("ios");

		iosDriver.listDevices = async () => [];
		androidDriver.listDevices = async () => [booted ? runningEmu : stoppedAvd];
		androidDriver.bootDevice = async () => {
			bootCalls++;
			await new Promise((r) => setTimeout(r, 30));
			booted = true;

			return "emulator-5554";
		};

		const [res1, res2] = await Promise.all([
			pool.openDevice({ sessionId: "ses-1", deviceId: "Pixel_8" }),
			pool.openDevice({ sessionId: "ses-2", deviceId: "Pixel_8" }),
		]);

		expect(bootCalls).toBe(1);
		expect(res1.device.id).toBe("emulator-5554");
		expect(res2.device.id).toBe("emulator-5554");

		// Reopening after boot must reuse the running emulator without booting again
		const res3 = await pool.openDevice({
			sessionId: "ses-3",
			deviceId: "Pixel_8",
		});

		expect(bootCalls).toBe(1);
		expect(res3.device.id).toBe("emulator-5554");
		expect(res3.device.booted).toBe(true);
	});
});
