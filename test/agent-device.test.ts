import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";

import {
	AGENT_DEVICE_MCP_SERVER_NAME,
	buildAgentDeviceBinding,
	buildAgentDeviceEnv,
	buildAgentDeviceMcpConfig,
	buildAgentDeviceQuickStart,
	buildAgentDeviceSessionName,
	buildAgentDeviceTarget,
	getAgentDeviceStateDir,
	resolveAgentDeviceBin,
} from "../src/agent-device";
import { resolveSystemNode } from "../src/drivers/toolchain";

describe("agent-device MCP integration", () => {
	test("resolves bundled agent-device bin from plugin dependencies", () => {
		const bin = resolveAgentDeviceBin();
		expect(bin).not.toBeNull();
		expect(bin!.endsWith("bin/agent-device.mjs")).toBe(true);
		expect(fs.existsSync(bin!)).toBe(true);
	});

	test("builds clean agent-device env with managed state dir and stripped ambient overrides", () => {
		const prevBase = process.env.AGENT_DEVICE_DAEMON_BASE_URL;
		const prevToken = process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
		const prevConfig = process.env.AGENT_DEVICE_CONFIG;
		const prevSession = process.env.AGENT_DEVICE_SESSION;

		process.env.AGENT_DEVICE_DAEMON_BASE_URL = "http://127.0.0.1:9999";
		process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN = "leaked-token";
		process.env.AGENT_DEVICE_CONFIG = "/tmp/other.json";
		process.env.AGENT_DEVICE_SESSION = "stray-session";

		try {
			const env = buildAgentDeviceEnv();
			expect(env.AGENT_DEVICE_STATE_DIR).toBe(getAgentDeviceStateDir());
			expect(env.AGENT_DEVICE_NO_UPDATE_NOTIFIER).toBe("1");
			expect(env.NO_COLOR).toBe("1");
			expect(env.FORCE_COLOR).toBe("0");
			expect(env.AGENT_DEVICE_DAEMON_BASE_URL).toBeUndefined();
			expect(env.AGENT_DEVICE_DAEMON_AUTH_TOKEN).toBeUndefined();
			expect(env.AGENT_DEVICE_CONFIG).toBeUndefined();
			expect(env.AGENT_DEVICE_SESSION).toBeUndefined();
		} finally {
			if (prevBase === undefined) {
				delete process.env.AGENT_DEVICE_DAEMON_BASE_URL;
			} else {
				process.env.AGENT_DEVICE_DAEMON_BASE_URL = prevBase;
			}

			if (prevToken === undefined) {
				delete process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN;
			} else {
				process.env.AGENT_DEVICE_DAEMON_AUTH_TOKEN = prevToken;
			}

			if (prevConfig === undefined) {
				delete process.env.AGENT_DEVICE_CONFIG;
			} else {
				process.env.AGENT_DEVICE_CONFIG = prevConfig;
			}

			if (prevSession === undefined) {
				delete process.env.AGENT_DEVICE_SESSION;
			} else {
				process.env.AGENT_DEVICE_SESSION = prevSession;
			}
		}
	});

	test("builds Mcp.LocalConfig honoring enabled toggle", () => {
		const enabledCfg = buildAgentDeviceMcpConfig({ enabled: true });
		expect(enabledCfg).not.toBeNull();
		expect(enabledCfg!.type).toBe("local");
		expect(enabledCfg!.command[0]).toBe(resolveSystemNode());
		expect(enabledCfg!.command[1]).toBe(resolveAgentDeviceBin()!);
		expect(enabledCfg!.command[2]).toBe("mcp");
		expect(enabledCfg!.disabled).toBe(false);
		expect(enabledCfg!.environment?.AGENT_DEVICE_STATE_DIR).toBe(
			getAgentDeviceStateDir()
		);

		const disabledCfg = buildAgentDeviceMcpConfig({ enabled: false });
		expect(disabledCfg!.disabled).toBe(true);
	});

	test("derives deterministic per-session names and platform-specific MCP targets", () => {
		const s1 = buildAgentDeviceSessionName("ses_1", "local", "emulator-5554");
		const s2 = buildAgentDeviceSessionName("ses_1", "local", "emulator-5554");
		const s3 = buildAgentDeviceSessionName("ses_2", "local", "emulator-5554");

		expect(s1).toBe(s2);
		expect(s1).not.toBe(s3);
		expect(s1).toMatch(/^oc-[0-9a-f]{16}$/);

		const androidTarget = buildAgentDeviceTarget(
			{ id: "emulator-5554", platform: "android" },
			s1
		);

		expect(androidTarget).toEqual({
			platform: "android",
			serial: "emulator-5554",
			session: s1,
		});

		const iosTarget = buildAgentDeviceTarget(
			{ id: "11111111-2222-3333-4444-555555555555", platform: "ios" },
			s1
		);

		expect(iosTarget).toEqual({
			platform: "ios",
			udid: "11111111-2222-3333-4444-555555555555",
			session: s1,
		});

		const binding = buildAgentDeviceBinding(
			{ id: "emulator-5554", platform: "android" },
			s1
		);

		expect(binding.mcpServer).toBe(AGENT_DEVICE_MCP_SERVER_NAME);
		expect(binding.available).toBe(true);

		const quickStart = buildAgentDeviceQuickStart(
			{ id: "emulator-5554", platform: "android", name: "Pixel 9" },
			s1
		);

		expect(quickStart).toContain("emulator-5554");
		expect(quickStart).toContain(s1);
	});

	test("bundled agent-device MCP server responds to stdio initialize handshake", async () => {
		const cfg = buildAgentDeviceMcpConfig({ enabled: true })!;
		const [cmd, ...args] = cfg.command;

		const child = spawn(cmd, args, {
			env: cfg.environment,
			stdio: ["pipe", "pipe", "pipe"],
		});

		try {
			const response = await new Promise<Record<string, unknown>>(
				(resolve, reject) => {
					let buf = "";
					let stderr = "";

					const timer = setTimeout(() => {
						reject(
							new Error(
								`Timed out waiting for MCP initialize response. stderr=${stderr}`
							)
						);
					}, 10_000);

					child.stderr?.on("data", (d: Buffer) => {
						stderr += d.toString();
					});

					child.stdout?.on("data", (d: Buffer) => {
						buf += d.toString();
						const lines = buf.split("\n");
						buf = lines.pop() ?? "";

						for (const line of lines) {
							const trimmed = line.trim();

							if (!trimmed) {
								continue;
							}

							try {
								const parsed = JSON.parse(trimmed) as Record<string, unknown>;

								if (parsed.id === 1) {
									clearTimeout(timer);
									resolve(parsed);

									return;
								}
							} catch {
								// ignore non-json lines
							}
						}
					});

					child.on("error", (err) => {
						clearTimeout(timer);
						reject(err);
					});

					const initReq = JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "initialize",
						params: {
							protocolVersion: "2024-11-05",
							capabilities: {},
							clientInfo: { name: "opencode-device-test", version: "1.0.0" },
						},
					});

					child.stdin?.write(`${initReq}\n`);
				}
			);

			expect(response.id).toBe(1);

			const result = response.result as {
				serverInfo?: { name?: string };
				capabilities?: { tools?: unknown };
			};

			expect(result?.serverInfo?.name).toBe("agent-device");
			expect(result?.capabilities?.tools).toBeDefined();
		} finally {
			child.stdin?.end();
			child.kill("SIGTERM");
		}
	});
});
