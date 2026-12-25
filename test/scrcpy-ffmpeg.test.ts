import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";

import { buildFfmpegArgs } from "../src/drivers/android/scrcpy-driver";
import { JpegStreamParser } from "../src/drivers/jpeg-parser";
import { resolveBinary } from "../src/drivers/toolchain";

describe("scrcpy ffmpeg pipeline", () => {
	test("buildFfmpegArgs preserves probed IDR keyframes and flushes immediately", () => {
		const args = buildFfmpegArgs();
		const inputIdx = args.indexOf("-i");

		expect(inputIdx).toBeGreaterThan(0);
		expect(args).not.toContain("nobuffer");

		const probeIdx = args.indexOf("-probesize");
		expect(probeIdx).toBeGreaterThan(-1);
		expect(Number(args[probeIdx + 1])).toBeLessThanOrEqual(4096);

		// Single-threaded decoder (before -i) and single-threaded MJPEG encoder (after -i)
		const inputThreadsIdx = args.indexOf("-threads");
		expect(inputThreadsIdx).toBeGreaterThan(-1);
		expect(inputThreadsIdx).toBeLessThan(inputIdx);
		expect(args[inputThreadsIdx + 1]).toBe("1");

		const outputThreadsIdx = args.indexOf("-threads", inputIdx);
		expect(outputThreadsIdx).toBeGreaterThan(inputIdx);
		expect(args[outputThreadsIdx + 1]).toBe("1");
	});

	test("emits JPEG frames immediately from a static-screen seeded IDR keyframe", async () => {
		const ffmpegBin = resolveBinary("ffmpeg");

		if (!ffmpegBin) {
			return;
		}

		// Generate a small Annex-B H.264 stream (SPS + PPS + single solid-color IDR)
		const gen = spawnSync(ffmpegBin, [
			"-hide_banner",
			"-loglevel",
			"error",
			"-f",
			"lavfi",
			"-i",
			"color=c=black:s=240x480:d=0.04:r=25",
			"-c:v",
			"libx264",
			"-profile:v",
			"baseline",
			"-tune",
			"zerolatency",
			"-f",
			"h264",
			"pipe:1",
		]);

		if (gen.status !== 0 || gen.stdout.length === 0) {
			return;
		}

		const h264 = gen.stdout;
		const AUD = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0xf0]);
		const proc = spawn(ffmpegBin, buildFfmpegArgs(), {
			stdio: ["pipe", "pipe", "pipe"],
		});

		try {
			const frames: { width: number; height: number; length: number }[] = [];

			const firstFrame = new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					reject(
						new Error(
							"Timed out waiting for JPEG frame from ffmpeg on static H.264 keyframe"
						)
					);
				}, 3000);

				const parser = new JpegStreamParser((jpeg, width, height) => {
					frames.push({ width, height, length: jpeg.length });

					if (frames.length === 1) {
						clearTimeout(timer);
						resolve();
					}
				});

				proc.stdout?.on("data", (chunk: Buffer) => {
					parser.push(chunk);
				});

				proc.once("exit", (code) => {
					if (frames.length === 0) {
						clearTimeout(timer);
						reject(new Error(`ffmpeg exited prematurely with code ${code}`));
					}
				});
			});

			// Seed initial keyframe twice with AUD while keeping stdin open (static screen)
			proc.stdin?.write(h264);
			proc.stdin?.write(AUD);
			proc.stdin?.write(h264);
			proc.stdin?.write(AUD);

			await firstFrame;

			expect(frames.length).toBeGreaterThanOrEqual(1);
			expect(frames[0].width).toBe(240);
			expect(frames[0].height).toBe(480);
			expect(frames[0].length).toBeGreaterThan(100);
		} finally {
			proc.stdin?.destroy();
			proc.kill("SIGKILL");
		}
	});
});
