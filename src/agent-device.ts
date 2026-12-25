import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Mcp } from "@opencode/plugin";

import {
	buildDeviceEnv,
	ensurePrivateDir,
	execText,
	getStateDir,
	resolveSystemNode,
} from "./drivers/toolchain";
import type { DevicePlatform, DeviceSummary } from "./types";

export const AGENT_DEVICE_MCP_SERVER_NAME = "agent-device";

const STRIPPED_AGENT_DEVICE_ENV_VARS = [
	"AGENT_DEVICE_DAEMON_BASE_URL",
	"AGENT_DEVICE_DAEMON_AUTH_TOKEN",
	"AGENT_DEVICE_CONFIG",
	"AGENT_DEVICE_SESSION",
] as const;

export interface AgentDeviceTarget {
	platform: DevicePlatform;
	udid?: string;
	serial?: string;
	session: string;
}

export interface AgentDeviceBinding {
	mcpServer: string;
	session: string;
	target: AgentDeviceTarget;
	available: boolean;
}

export function getAgentDeviceStateDir(): string {
	return path.join(getStateDir(), "agent-device");
}

export async function ensureAgentDeviceStateDir(): Promise<string> {
	const dir = getAgentDeviceStateDir();
	await ensurePrivateDir(dir);

	return dir;
}

/**
 * Resolves the bundled `agent-device` CLI/MCP entrypoint (`bin/agent-device.mjs`)
 * directly from this plugin's npm dependency — no global install or PATH lookup needed.
 */
export function resolveAgentDeviceBin(): string | null {
	const candidates: string[] = [];

	try {
		const resolved = import.meta.resolve("agent-device");

		const entryPath = resolved.startsWith("file:")
			? fileURLToPath(resolved)
			: resolved;

		// Public "." export is <pkg>/dist/src/index.js → package root is 2 levels up from dist/src
		const pkgRoot = path.resolve(path.dirname(entryPath), "../..");
		candidates.push(path.join(pkgRoot, "bin", "agent-device.mjs"));
	} catch {
		// fall through
	}

	try {
		const req = createRequire(import.meta.url);
		const entryPath = req.resolve("agent-device");
		const pkgRoot = path.resolve(path.dirname(entryPath), "../..");
		candidates.push(path.join(pkgRoot, "bin", "agent-device.mjs"));
	} catch {
		// fall through
	}

	const here = import.meta.dirname;
	candidates.push(
		path.resolve(here, "../node_modules/agent-device/bin/agent-device.mjs"),
		path.resolve(here, "../../agent-device/bin/agent-device.mjs")
	);

	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}

	return null;
}

/**
 * Builds the environment for `agent-device` MCP server and CLI cleanup calls:
 * - Inherits `buildDeviceEnv()` (Android SDK platform-tools/emulator, Homebrew, strips ELECTRON_*)
 * - Strips ambient `AGENT_DEVICE_*` overrides that could hijack the managed daemon/session
 * - Pins `AGENT_DEVICE_STATE_DIR` so the MCP server and plugin share the same daemon & sessions
 */
export function buildAgentDeviceEnv(
	extra: Record<string, string> = {}
): Record<string, string> {
	const base = buildDeviceEnv();
	const env: Record<string, string> = {};

	for (const [key, val] of Object.entries(base)) {
		if (val === undefined) {
			continue;
		}

		if ((STRIPPED_AGENT_DEVICE_ENV_VARS as readonly string[]).includes(key)) {
			continue;
		}

		env[key] = val;
	}

	env.AGENT_DEVICE_STATE_DIR = getAgentDeviceStateDir();
	env.AGENT_DEVICE_NO_UPDATE_NOTIFIER = "1";
	env.FORCE_COLOR = "0";
	env.NO_COLOR = "1";

	return { ...env, ...extra };
}

/**
 * Builds the OpenCode local MCP server config for the bundled `agent-device` MCP server.
 * Always runs under the system Node binary (not Bun/Electron) since `agent-device` targets Node >=22.12.
 */
export function buildAgentDeviceMcpConfig(opts: {
	enabled: boolean;
}): Mcp.LocalConfig | null {
	const binPath = resolveAgentDeviceBin();

	if (!binPath) {
		return null;
	}

	return new Mcp.LocalConfig({
		type: "local",
		command: [resolveSystemNode(), binPath, "mcp"],
		environment: buildAgentDeviceEnv(),
		disabled: !opts.enabled,
	});
}

/**
 * Derives a deterministic, safe `agent-device` session name scoped to an OpenCode session + device.
 */
export function buildAgentDeviceSessionName(
	opencodeSessionId: string,
	hostId: string,
	deviceId: string
): string {
	const digest = crypto
		.createHash("sha256")
		.update(`${opencodeSessionId}\0${hostId}\0${deviceId}`)
		.digest("hex")
		.slice(0, 16);

	return `oc-${digest}`;
}

export function buildAgentDeviceTarget(
	device: Pick<DeviceSummary, "id" | "platform">,
	session: string
): AgentDeviceTarget {
	return device.platform === "ios"
		? { platform: "ios", udid: device.id, session }
		: { platform: "android", serial: device.id, session };
}

export function buildAgentDeviceBinding(
	device: Pick<DeviceSummary, "id" | "platform">,
	session: string
): AgentDeviceBinding {
	return {
		mcpServer: AGENT_DEVICE_MCP_SERVER_NAME,
		session,
		target: buildAgentDeviceTarget(device, session),
		available: Boolean(resolveAgentDeviceBin()),
	};
}

export function buildAgentDeviceQuickStart(
	device: Pick<DeviceSummary, "id" | "platform" | "name">,
	session: string
): string {
	const target = buildAgentDeviceTarget(device, session);
	const targetJson = JSON.stringify(target);

	const appPlaceholder =
		device.platform === "ios" ? "com.example.app" : "com.example.app";

	return [
		`Live preview panel is open for ${device.name} (${device.platform}: ${device.id}).`,
		`Control this device using the bundled "${AGENT_DEVICE_MCP_SERVER_NAME}" MCP server with session "${session}":`,
		`1. Start the automation session by calling open with ${JSON.stringify({ ...target, app: appPlaceholder })} (or omit app / discover via apps with ${targetJson}).`,
		`2. Drive the UI with snapshot, press, fill, scroll, swipe, back, wait, is, get, find using { session: "${session}", settle: true }.`,
		`3. Call device_close when finished to release both the live panel and the agent-device session.`,
	].join("\n");
}

/**
 * Releases an `agent-device` session if the managed daemon is currently running.
 * No-ops immediately if no `daemon.json` exists in the state directory.
 */
export async function closeAgentDeviceSession(session: string): Promise<void> {
	const stateDir = getAgentDeviceStateDir();

	if (!fs.existsSync(path.join(stateDir, "daemon.json"))) {
		return;
	}

	const binPath = resolveAgentDeviceBin();

	if (!binPath) {
		return;
	}

	await execText(
		resolveSystemNode(),
		[binPath, "close", "--session", session],
		10_000,
		buildAgentDeviceEnv()
	).catch(() => {
		// Ignore SESSION_NOT_FOUND or daemon already stopped
	});
}
