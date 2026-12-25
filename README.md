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

- **iOS Simulators (macOS):** Xcode + Command Line Tools (`xcrun simctl`)
- **Android Emulators / Devices:** Android SDK Platform-Tools (`adb`), Android Emulator (`emulator`), and `scrcpy`

## Development

```bash
bun install
bun run check
bun run typecheck
bun run typecheck:gui
bun test
```

## Releasing

Versions in `package.json` and `gui/plugin.toml` are kept in lockstep. To cut a new release:

```bash
bun run release patch   # or minor | major | X.Y.Z
git push origin main --follow-tags
```

Pushing a `v*.*.*` tag triggers GitHub Actions to run all checks, publish to npm via OIDC Trusted Publishing (with provenance, no stored `NPM_TOKEN`), and create a GitHub Release with auto-generated notes.

## License

[MIT](./LICENSE)
