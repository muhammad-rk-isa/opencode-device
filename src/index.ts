import { Plugin } from "@opencode/plugin";

import {
	AGENT_DEVICE_MCP_SERVER_NAME,
	buildAgentDeviceMcpConfig,
} from "./agent-device";
import { DevicePool } from "./pool";
import { DeviceRpc } from "./rpc";
import { registerDeviceTools } from "./tools";
import type {
	DeviceActionPayload,
	DevicePlatform,
	DeviceSettings,
} from "./types";

function toJsonObj<T>(val: T): Record<string, unknown> {
	return JSON.parse(JSON.stringify(val)) as Record<string, unknown>;
}

export default Plugin.define({
	id: "opencode-device",
	async setup(ctx) {
		const pool = DevicePool.acquire();
		await pool.init();

		const mcpRegistration = await ctx.mcp.transform((editor) => {
			const settings = pool.getSettings();

			const enabled =
				settings.enableDeviceSupport && settings.enableAgentDeviceAccess;

			const config = buildAgentDeviceMcpConfig({ enabled });

			if (config) {
				editor.set(AGENT_DEVICE_MCP_SERVER_NAME, config);
			}
		});

		const registration = await ctx.rpc.register(DeviceRpc, {
			getState: async () => toJsonObj(pool.getState()),
			configure: async (input) => {
				const prev = pool.getSettings();

				const nextState = await pool.configure(
					input as Partial<DeviceSettings>
				);

				const next = pool.getSettings();

				const prevEnabled =
					prev.enableDeviceSupport && prev.enableAgentDeviceAccess;

				const nextEnabled =
					next.enableDeviceSupport && next.enableAgentDeviceAccess;

				if (prevEnabled !== nextEnabled) {
					await ctx.mcp.reload().catch(() => {});
				}

				return toJsonObj(nextState);
			},
			refreshDevices: async () => {
				await pool.refreshDevices();

				return toJsonObj(pool.getState());
			},
			openDevice: async (input) => {
				const params = input as {
					sessionId: string;
					hostId?: string;
					deviceId?: string;
					platform?: DevicePlatform;
					boot?: boolean;
				};

				const res = await pool.openDevice({ ...params, openedByAgent: false });

				return toJsonObj({ ...res, state: pool.getState() });
			},
			closeDevice: async (input) => {
				const params = input as {
					sessionId?: string;
					hostId?: string;
					deviceId?: string;
					shutdown?: boolean;
				};

				await pool.closeDevice(params);

				return toJsonObj(pool.getState());
			},
			shutdownDevice: async (input) => {
				const params = input as { hostId: string; deviceId: string };
				await pool.shutdownDevice(params.hostId, params.deviceId);

				return toJsonObj(pool.getState());
			},
			stopAllDevices: async () => {
				await pool.stopAllDevices();

				return toJsonObj(pool.getState());
			},
			getDetail: async (input) => {
				const params = input as { hostId: string; deviceId: string };

				return toJsonObj(
					await pool.getDeviceDetail(params.hostId, params.deviceId)
				);
			},
			getAccessibility: async (input) => {
				const params = input as { hostId: string; deviceId: string };

				return toJsonObj(
					await pool.getAccessibility(params.hostId, params.deviceId)
				);
			},
			performAction: async (input) => {
				const params = input as {
					hostId: string;
					deviceId: string;
					action: DeviceActionPayload;
				};

				return toJsonObj(
					await pool.performAction(
						params.hostId,
						params.deviceId,
						params.action
					)
				);
			},
			takeScreenshot: async (input) => {
				const params = input as {
					hostId: string;
					deviceId: string;
					saveToDisk?: boolean;
				};

				return toJsonObj(
					await pool.screenshot(
						params.hostId,
						params.deviceId,
						Boolean(params.saveToDisk)
					)
				);
			},
		});

		const unsub = pool.subscribe({
			onStateChanged: (state) => {
				registration.events
					.emit("stateChanged", toJsonObj(state))
					.catch(() => {});
			},
			onSessionOpened: (session) => {
				registration.events
					.emit("sessionOpened", toJsonObj(session))
					.catch(() => {});
			},
			onSessionClosed: (sessionId, hostId, deviceId) => {
				registration.events
					.emit("sessionClosed", toJsonObj({ sessionId, hostId, deviceId }))
					.catch(() => {});
			},
		});

		await registerDeviceTools(ctx, pool);

		return async () => {
			unsub();
			await mcpRegistration.dispose().catch(() => {});
			await pool.release();
		};
	},
});
