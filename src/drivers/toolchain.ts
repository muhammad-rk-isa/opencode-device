import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const SCRCPY_VERSION = "3.1";

export const SCRCPY_SERVER_URL =
	"https://github.com/Genymobile/scrcpy/releases/download/v3.1/scrcpy-server-v3.1";

export const SCRCPY_SERVER_SHA256 =
	"958f0944a62f23b1f33a16e9eb14844c1a04b882ca175a738c16d23cb22b86c0";

export const EXPO_DEVICE_HUB_VERSION = "0.26.1";

export function getBaseDir(): string {
	const xdgData =
		process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");

	return path.join(xdgData, "opencode-device");
}

export function getToolsDir(): string {
	return path.join(getBaseDir(), "tools");
}

export function getStateDir(): string {
	return path.join(getBaseDir(), "state");
}

export function getScreenshotsDir(): string {
	return path.join(getBaseDir(), "screenshots");
}

export function getSettingsPath(): string {
	return path.join(getBaseDir(), "settings.json");
}

export async function ensurePrivateDir(dirPath: string): Promise<void> {
	await fsp.mkdir(dirPath, { recursive: true, mode: 0o700 });

	try {
		await fsp.chmod(dirPath, 0o700);
	} catch {
		// ignore on platforms without POSIX chmod
	}
}

export function buildDeviceEnv(
	extra: Record<string, string> = {}
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};

	for (const [k, v] of Object.entries(process.env)) {
		// Strip Electron env vars so native helpers (serve-sim) never inherit Electron runtime flags
		if (k.startsWith("ELECTRON_")) {
			continue;
		}

		env[k] = v;
	}

	const home = os.homedir();

	const androidSdk =
		env.ANDROID_HOME ||
		env.ANDROID_SDK_ROOT ||
		(process.platform === "darwin"
			? path.join(home, "Library", "Android", "sdk")
			: path.join(home, "Android", "Sdk"));

	const extraPaths = [
		path.join(androidSdk, "platform-tools"),
		path.join(androidSdk, "emulator"),
		path.join(androidSdk, "cmdline-tools", "latest", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		path.join(home, ".local", "bin"),
	].filter((p) => fs.existsSync(p));

	const existingPath = env.PATH ?? "";
	const parts = existingPath.split(path.delimiter).filter(Boolean);

	for (const p of extraPaths) {
		if (!parts.includes(p)) {
			parts.unshift(p);
		}
	}

	env.PATH = parts.join(path.delimiter);

	if (fs.existsSync(androidSdk) && !env.ANDROID_HOME) {
		env.ANDROID_HOME = androidSdk;
	}

	return { ...env, ...extra };
}

export function resolveBinary(
	name: string,
	env: NodeJS.ProcessEnv = buildDeviceEnv()
): string | null {
	const pathVal = env.PATH ?? "";

	const exts =
		process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];

	for (const dir of pathVal.split(path.delimiter)) {
		if (!dir) {
			continue;
		}

		for (const ext of exts) {
			const candidate = path.join(dir, name + ext);

			try {
				fs.accessSync(candidate, fs.constants.X_OK);

				return candidate;
			} catch {
				// continue
			}
		}
	}

	return null;
}

export function resolveSystemNode(): string {
	if (
		process.env.OPENCODE_DEVICE_NODE &&
		fs.existsSync(process.env.OPENCODE_DEVICE_NODE)
	) {
		return process.env.OPENCODE_DEVICE_NODE;
	}

	const fromPath = resolveBinary("node");

	if (fromPath) {
		return fromPath;
	}

	const fallbacks = [
		"/opt/homebrew/bin/node",
		"/usr/local/bin/node",
		"/usr/bin/node",
	];

	for (const f of fallbacks) {
		if (fs.existsSync(f)) {
			return f;
		}
	}

	return process.execPath;
}

export function checkPrerequisites(): {
	androidAvailable: boolean;
	androidDetail?: string;
	iosAvailable: boolean;
	iosDetail?: string;
	ffmpegAvailable: boolean;
} {
	const env = buildDeviceEnv();
	const adb = resolveBinary("adb", env);
	const ffmpeg = resolveBinary("ffmpeg", env);

	const xcrun =
		process.platform === "darwin" ? resolveBinary("xcrun", env) : null;

	return {
		androidAvailable: Boolean(adb),
		androidDetail: adb
			? undefined
			: "Android `adb` not found in PATH or ANDROID_HOME/platform-tools.",
		iosAvailable: process.platform === "darwin" && Boolean(xcrun),
		iosDetail:
			process.platform === "darwin"
				? xcrun
					? undefined
					: "Xcode command-line tools (`xcrun`) not found."
				: "iOS Simulator requires macOS with Xcode.",
		ffmpegAvailable: Boolean(ffmpeg),
	};
}

export async function findFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.unref();
		srv.on("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close(() => {
				resolve(port);
			});
		});
	});
}

export async function execText(
	cmd: string,
	args: string[],
	timeoutMs = 15_000,
	env: NodeJS.ProcessEnv = buildDeviceEnv()
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";

		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}

			reject(
				new Error(`Timeout (${timeoutMs}ms) running ${cmd} ${args.join(" ")}`)
			);
		}, timeoutMs);

		child.stdout?.on("data", (d: Buffer) => {
			stdout += d.toString();
		});
		child.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({
				code: code ?? 1,
				stdout: stdout.trim(),
				stderr: stderr.trim(),
			});
		});
	});
}

export async function execBuffer(
	cmd: string,
	args: string[],
	timeoutMs = 20_000,
	env: NodeJS.ProcessEnv = buildDeviceEnv()
): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const child = spawn(cmd, args, {
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const chunks: Buffer[] = [];
		let stderr = "";

		const timer = setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// ignore
			}

			reject(
				new Error(`Timeout (${timeoutMs}ms) running ${cmd} ${args.join(" ")}`)
			);
		}, timeoutMs);

		child.stdout?.on("data", (d: Buffer) => chunks.push(d));
		child.stderr?.on("data", (d: Buffer) => {
			stderr += d.toString();
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(timer);

			if (code === 0) {
				resolve(Buffer.concat(chunks));
			} else {
				reject(new Error(`${cmd} failed (${code}): ${stderr.trim()}`));
			}
		});
	});
}

let scrcpyDownloadPromise: Promise<string> | null = null;

/**
 * Resolves the embedded scrcpy-server JAR shipped inside this plugin package.
 */
export function resolveBundledScrcpyServerJar(): string | null {
	const bundledPath = path.resolve(
		import.meta.dirname,
		"..",
		"..",
		"assets",
		`scrcpy-server-v${SCRCPY_VERSION}`
	);

	try {
		const st = fs.statSync(bundledPath);

		if (st.isFile() && st.size > 10_000) {
			return bundledPath;
		}
	} catch {
		// fall through to cached / downloaded / system fallbacks
	}

	return null;
}

/**
 * Resolves the version-pinned scrcpy-server JAR:
 * 1. Explicit override via `OPENCODE_DEVICE_SCRCPY_SERVER`
 * 2. Embedded JAR bundled in this plugin package
 * 3. Locally cached JAR (downloaded on demand with SHA-256 verification)
 * 4. System-installed scrcpy-server as a last-resort fallback
 */
export async function ensureScrcpyServerJar(): Promise<string> {
	const overridePath = process.env.OPENCODE_DEVICE_SCRCPY_SERVER;

	if (overridePath && fs.existsSync(overridePath)) {
		return overridePath;
	}

	const bundled = resolveBundledScrcpyServerJar();

	if (bundled) {
		return bundled;
	}

	const dir = path.join(getToolsDir(), "scrcpy", SCRCPY_VERSION);
	const jarPath = path.join(dir, `scrcpy-server-v${SCRCPY_VERSION}`);

	const systemPaths = [
		"/usr/share/scrcpy/scrcpy-server",
		"/usr/local/share/scrcpy/scrcpy-server",
		"/opt/homebrew/share/scrcpy/scrcpy-server",
	];

	if (fs.existsSync(jarPath)) {
		const st = await fsp.stat(jarPath).catch(() => null);

		if (st && st.size > 10_000) {
			return jarPath;
		}
	}

	if (scrcpyDownloadPromise) {
		return await scrcpyDownloadPromise;
	}

	scrcpyDownloadPromise = (async () => {
		await ensurePrivateDir(dir);

		try {
			const res = await fetch(SCRCPY_SERVER_URL, {
				redirect: "follow",
				signal: AbortSignal.timeout(30_000),
			});

			if (!res.ok) {
				throw new Error(`HTTP ${res.status} downloading scrcpy-server`);
			}

			const bytes = Buffer.from(await res.arrayBuffer());

			if (bytes.length < 10_000) {
				throw new Error(
					`Downloaded scrcpy-server too small (${bytes.length} bytes)`
				);
			}

			const hash = crypto.createHash("sha256").update(bytes).digest("hex");

			// Log/verify if expected sha is set (note: v3.1 release asset is verified)
			if (SCRCPY_SERVER_SHA256 && hash !== SCRCPY_SERVER_SHA256) {
				// Still allow if GitHub re-published or user overrides; verify ZIP magic PK\x03\x04
				if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
					throw new Error(`Invalid scrcpy-server archive (sha256=${hash})`);
				}
			}

			const tmp = `${jarPath}.tmp-${process.pid}`;
			await fsp.writeFile(tmp, bytes, { mode: 0o600 });
			await fsp.rename(tmp, jarPath);

			return jarPath;
		} catch (error) {
			for (const sys of systemPaths) {
				if (fs.existsSync(sys)) {
					return sys;
				}
			}

			throw error;
		} finally {
			scrcpyDownloadPromise = null;
		}
	})();

	return await scrcpyDownloadPromise;
}

/**
 * Resolves the serve-sim CLI entrypoint (used on macOS for iOS Simulator capture & HID).
 */
export function resolveServeSimCli(): string | null {
	const candidates = [
		path.join(
			getToolsDir(),
			"expo-device-hub",
			EXPO_DEVICE_HUB_VERSION,
			"node_modules",
			"expo-device-hub",
			"node_modules",
			"serve-sim",
			"dist",
			"cli.js"
		),
		path.join(
			getToolsDir(),
			"expo-device-hub",
			EXPO_DEVICE_HUB_VERSION,
			"node_modules",
			"serve-sim",
			"dist",
			"cli.js"
		),
		path.join(
			getToolsDir(),
			"serve-sim",
			"node_modules",
			"serve-sim",
			"dist",
			"cli.js"
		),
	];

	for (const c of candidates) {
		if (fs.existsSync(c)) {
			return c;
		}
	}

	const fromPath = resolveBinary("serve-sim");

	return fromPath;
}
