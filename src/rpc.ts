import { Rpc } from "@opencode/plugin/rpc";

const anyObj = { type: "object", additionalProperties: true } as const;
const emptyObj = { type: "object", additionalProperties: false } as const;

export const DeviceRpc = Rpc.define({
	id: "device",
	methods: {
		getState: {
			input: emptyObj,
			output: anyObj,
		},
		configure: {
			input: anyObj,
			output: anyObj,
		},
		refreshDevices: {
			input: emptyObj,
			output: anyObj,
		},
		openDevice: {
			input: {
				type: "object",
				properties: {
					sessionId: { type: "string" },
					hostId: { type: "string" },
					deviceId: { type: "string" },
					platform: { type: "string" },
					boot: { type: "boolean" },
				},
				required: ["sessionId"],
				additionalProperties: false,
			},
			output: anyObj,
		},
		closeDevice: {
			input: {
				type: "object",
				properties: {
					sessionId: { type: "string" },
					hostId: { type: "string" },
					deviceId: { type: "string" },
					shutdown: { type: "boolean" },
				},
				additionalProperties: false,
			},
			output: anyObj,
		},
		shutdownDevice: {
			input: {
				type: "object",
				properties: {
					hostId: { type: "string" },
					deviceId: { type: "string" },
				},
				required: ["hostId", "deviceId"],
				additionalProperties: false,
			},
			output: anyObj,
		},
		stopAllDevices: {
			input: emptyObj,
			output: anyObj,
		},
		getDetail: {
			input: {
				type: "object",
				properties: {
					hostId: { type: "string" },
					deviceId: { type: "string" },
				},
				required: ["hostId", "deviceId"],
				additionalProperties: false,
			},
			output: anyObj,
		},
		getAccessibility: {
			input: {
				type: "object",
				properties: {
					hostId: { type: "string" },
					deviceId: { type: "string" },
				},
				required: ["hostId", "deviceId"],
				additionalProperties: false,
			},
			output: anyObj,
		},
		performAction: {
			input: {
				type: "object",
				properties: {
					hostId: { type: "string" },
					deviceId: { type: "string" },
					action: anyObj,
				},
				required: ["hostId", "deviceId", "action"],
				additionalProperties: false,
			},
			output: anyObj,
		},
		takeScreenshot: {
			input: {
				type: "object",
				properties: {
					hostId: { type: "string" },
					deviceId: { type: "string" },
					saveToDisk: { type: "boolean" },
				},
				required: ["hostId", "deviceId"],
				additionalProperties: false,
			},
			output: anyObj,
		},
	},
	events: {
		stateChanged: {
			schema: anyObj,
		},
		sessionOpened: {
			schema: anyObj,
		},
		sessionClosed: {
			schema: anyObj,
		},
	},
});
