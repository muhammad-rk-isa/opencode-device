import type { Plugin } from "@opencode/plugin";

import {
	AGENT_DEVICE_MCP_SERVER_NAME,
	buildAgentDeviceBinding,
	buildAgentDeviceQuickStart,
	buildAgentDeviceSessionName,
} from "./agent-device";
import type { DevicePool } from "./pool";
import type { DevicePlatform } from "./types";

export const DEVICE_AGENT_INSTRUCTIONS = `## OpenCode Devices

Use the \`device_*\` lifecycle tools together with the bundled \`${AGENT_DEVICE_MCP_SERVER_NAME}\` MCP server to inspect and automate iOS Simulators, Android Emulators, and connected Android devices while the user watches live in the Desktop Device panel:
1. Call \`device_list\` to discover available simulators, emulators, physical devices, and open sessions.
2. Call \`device_open\` with \`deviceId\` (or \`platform\`: "ios" | "android") to boot the device if stopped, open it in the live Device panel, and get its bound \`agentDevice.target\` (\`platform\`, \`udid\`/\`serial\`, and \`session\`).
3. Use the bundled \`${AGENT_DEVICE_MCP_SERVER_NAME}\` MCP server for all app launching, UI inspection, and interaction — pass the \`agentDevice.target\` fields from \`device_open\` to \`open\`, then drive the UI with \`snapshot\`, \`press\`, \`fill\`, \`scroll\`, \`swipe\`, \`back\`, \`wait\`, \`is\`, \`get\`, and \`find\` (prefer \`@refs\`/selectors and \`settle: true\` over raw coordinates).
4. Use \`device_screenshot\` when you need a direct PNG screenshot of the live device.
5. Call \`device_close\` when finished to release both the live panel session and the \`${AGENT_DEVICE_MCP_SERVER_NAME}\` session (pass \`shutdown: true\` only if the user asks to power off the simulator/emulator).`;

function resolveTarget(
	pool: DevicePool,
	sessionId: string,
	input: { hostId?: string; deviceId?: string }
): { hostId: string; deviceId: string } {
	const hostId = input.hostId ?? "local";

	if (input.deviceId) {
		return { hostId, deviceId: input.deviceId };
	}

	const state = pool.getState();

	const open =
		state.sessions.find((s) => s.sessionId === sessionId) ?? state.sessions[0];

	if (!open) {
		throw new Error(
			"No open device session. Call device_open first or pass deviceId."
		);
	}

	return { hostId: open.hostId, deviceId: open.deviceId };
}

export async function registerDeviceTools(
	ctx: Parameters<Plugin.Plugin["setup"]>[0],
	pool: DevicePool
): Promise<void> {
	const guardAccess = () => {
		const settings = pool.getSettings();

		if (!settings.enableDeviceSupport || !settings.enableAgentDeviceAccess) {
			return "Device access is disabled. Ask the user to enable Device support and Agent access in Settings > Devices.";
		}

		return null;
	};

	await ctx.tool.transform((editor) => {
		editor.add({
			name: "device_list",
			description:
				"List available iOS Simulators, Android Emulators/AVDs, connected physical Android devices, and open sessions.",
			input: {
				type: "object",
				properties: {
					platform: { type: "string", enum: ["ios", "android"] },
				},
				additionalProperties: false,
			},
			execute: async (rawInput, toolCtx) => {
				const denied = guardAccess();

				if (denied) {
					return { content: denied };
				}

				const input = (rawInput ?? {}) as { platform?: DevicePlatform };
				await pool.refreshDevices().catch(() => {});
				const state = pool.getState();

				const devices = input.platform
					? state.devices.filter((d) => d.platform === input.platform)
					: state.devices;

				const open = state.sessions.filter(
					(s) => s.sessionId === String(toolCtx.sessionID)
				);

				return {
					content: JSON.stringify(
						{
							hostStatus: state.hostStatus,
							prerequisites: state.prerequisites,
							mcpServer: AGENT_DEVICE_MCP_SERVER_NAME,
							devices,
							open,
						},
						null,
						2
					),
				};
			},
		});

		editor.add({
			name: "device_open",
			description:
				"Open an iOS Simulator, Android Emulator, or connected Android device in the live Device panel (booting it if stopped) and return the bound agent-device MCP target and session.",
			input: {
				type: "object",
				properties: {
					deviceId: { type: "string" },
					platform: { type: "string", enum: ["ios", "android"] },
					hostId: { type: "string" },
				},
				additionalProperties: false,
			},
			execute: async (rawInput, toolCtx) => {
				const denied = guardAccess();

				if (denied) {
					return { content: denied };
				}

				const input = (rawInput ?? {}) as {
					deviceId?: string;
					platform?: DevicePlatform;
					hostId?: string;
				};

				const sessionId = String(toolCtx.sessionID);

				const res = await pool.openDevice({
					sessionId,
					hostId: input.hostId,
					deviceId: input.deviceId,
					platform: input.platform,
					boot: true,
					openedByAgent: true,
				});

				const agentSession =
					res.session.agentDeviceSession ??
					buildAgentDeviceSessionName(
						sessionId,
						res.device.hostId,
						res.device.id
					);

				return {
					content: JSON.stringify(
						{
							device: res.device,
							session: res.session,
							agentDevice: buildAgentDeviceBinding(res.device, agentSession),
							quickStart: buildAgentDeviceQuickStart(res.device, agentSession),
						},
						null,
						2
					),
				};
			},
		});

		editor.add({
			name: "device_screenshot",
			description:
				"Capture a PNG screenshot of an open iOS Simulator or Android device.",
			input: {
				type: "object",
				properties: {
					deviceId: { type: "string" },
					hostId: { type: "string" },
				},
				additionalProperties: false,
			},
			execute: async (rawInput, toolCtx) => {
				const denied = guardAccess();

				if (denied) {
					return { content: denied };
				}

				const target = resolveTarget(
					pool,
					String(toolCtx.sessionID),
					rawInput ?? {}
				);

				const shot = await pool.screenshot(
					target.hostId,
					target.deviceId,
					false
				);

				return {
					content: [
						{
							type: "text",
							text: JSON.stringify(
								{
									deviceId: target.deviceId,
									width: shot.width,
									height: shot.height,
								},
								null,
								2
							),
						},
						{
							type: "file",
							uri: `data:image/png;base64,${shot.data}`,
							mime: "image/png",
							name: `${target.deviceId}.png`,
						},
					],
				};
			},
		});

		editor.add({
			name: "device_close",
			description:
				"Release the session's claim on a device, close its agent-device session, and stop streaming. Set shutdown=true to also power off a simulator/emulator.",
			input: {
				type: "object",
				properties: {
					deviceId: { type: "string" },
					hostId: { type: "string" },
					shutdown: { type: "boolean" },
				},
				additionalProperties: false,
			},
			execute: async (rawInput, toolCtx) => {
				const input = (rawInput ?? {}) as {
					deviceId?: string;
					hostId?: string;
					shutdown?: boolean;
				};

				await pool.closeDevice({
					sessionId: String(toolCtx.sessionID),
					hostId: input.hostId,
					deviceId: input.deviceId,
					shutdown: Boolean(input.shutdown),
				});

				return { content: JSON.stringify({ ok: true }) };
			},
		});
	});

	await ctx.session.hook("context", (req) => {
		const settings = pool.getSettings();

		if (!settings.enableDeviceSupport || !settings.enableAgentDeviceAccess) {
			return;
		}

		req.system.push({ type: "text", text: DEVICE_AGENT_INSTRUCTIONS });
	});
}
