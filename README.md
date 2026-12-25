# opencode-device

Interactive iOS Simulator, Android Emulator, and physical Android device panel plugin for [OpenCode](https://opencode.ai) Desktop (Rune native `ui.surface`), paired with the bundled `agent-device` MCP server for live UI inspection and automation.

## Features

- **Live Device Panel:** Stream and interact with iOS Simulators, Android Emulators, and physical Android devices directly inside OpenCode Desktop.
- **Agent Lifecycle Tools:** Exposes `device_list`, `device_open`, `device_screenshot`, and `device_close` tools to OpenCode agents.
- **Bundled `agent-device` MCP Server:** Automatically wires up `agent-device` so agents can launch apps, take accessibility snapshots, tap/fill/scroll, and verify UI state while you watch live.

## Installation

Add `opencode-device` to your OpenCode configuration (`opencode.json`):

```json
{
	"plugin": ["opencode-device"]
}
```

## Prerequisites

- **OpenCode:** `>= 2.6.0` (`>= 2.6.4` when paired with OpenCode Desktop)
- **OpenCode Desktop (Rune):** `>= 2.6.4` (GUI plugin contract `1.22` and `server-rpc` capability)
- **iOS Simulators (macOS):** Xcode + Command Line Tools (`xcrun simctl`)
- **Android Emulators / Devices:** Android SDK Platform-Tools (`adb`), Android Emulator (`emulator`), and `ffmpeg` (required for low-latency H.264 → JPEG video streaming). `scrcpy-server` is embedded directly in this plugin—no separate `scrcpy` installation is required.

## Development

```bash
bun install
bun run check
bun run typecheck
bun run typecheck:gui
bun test
```

## License

[MIT](./LICENSE)
