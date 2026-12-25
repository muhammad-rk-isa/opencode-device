import { describe, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
	SCRCPY_SERVER_SHA256,
	SCRCPY_VERSION,
	ensureScrcpyServerJar,
	resolveBundledScrcpyServerJar,
} from "../src/drivers/toolchain";

describe("embedded scrcpy-server", () => {
	test("ships verified scrcpy-server JAR in assets/", () => {
		const jarPath = resolveBundledScrcpyServerJar();
		expect(jarPath).not.toBeNull();
		expect(path.basename(jarPath!)).toBe(`scrcpy-server-v${SCRCPY_VERSION}`);

		const bytes = fs.readFileSync(jarPath!);
		// ZIP/JAR magic bytes: PK\x03\x04
		expect(bytes[0]).toBe(0x50);
		expect(bytes[1]).toBe(0x4b);

		const hash = crypto.createHash("sha256").update(bytes).digest("hex");
		expect(hash).toBe(SCRCPY_SERVER_SHA256);
	});

	test("ensureScrcpyServerJar returns the embedded JAR by default", async () => {
		const prev = process.env.OPENCODE_DEVICE_SCRCPY_SERVER;
		delete process.env.OPENCODE_DEVICE_SCRCPY_SERVER;

		try {
			const bundled = resolveBundledScrcpyServerJar();
			expect(bundled).not.toBeNull();
			const resolved = await ensureScrcpyServerJar();
			expect(resolved).toBe(bundled!);
		} finally {
			if (prev !== undefined) {
				process.env.OPENCODE_DEVICE_SCRCPY_SERVER = prev;
			}
		}
	});

	test("ensureScrcpyServerJar respects OPENCODE_DEVICE_SCRCPY_SERVER override", async () => {
		const prev = process.env.OPENCODE_DEVICE_SCRCPY_SERVER;
		const customPath = path.resolve(
			import.meta.dir,
			"..",
			"assets",
			"scrcpy-LICENSE"
		);

		process.env.OPENCODE_DEVICE_SCRCPY_SERVER = customPath;

		try {
			const resolved = await ensureScrcpyServerJar();
			expect(resolved).toBe(customPath);
		} finally {
			if (prev === undefined) {
				delete process.env.OPENCODE_DEVICE_SCRCPY_SERVER;
			} else {
				process.env.OPENCODE_DEVICE_SCRCPY_SERVER = prev;
			}
		}
	});
});
