import { readFileSync } from "node:fs";
import path from "node:path";

const SEMVER_RE =
	/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const root = path.resolve(import.meta.dir, "..");
const pkgPath = path.resolve(root, "package.json");
const tomlPath = path.resolve(root, "gui/plugin.toml");

const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: string };
const pkgVersion = pkg.version;

if (!pkgVersion || !SEMVER_RE.test(pkgVersion)) {
	console.error(`Invalid version in package.json: ${String(pkgVersion)}`);
	process.exit(1);
}

const tomlContent = readFileSync(tomlPath, "utf-8");
const tomlMatch = /^version\s*=\s*"(?<version>[^"]+)"/m.exec(tomlContent);
const tomlVersion = tomlMatch?.groups?.version;

if (!tomlVersion || !SEMVER_RE.test(tomlVersion)) {
	console.error(
		`Invalid or missing version in gui/plugin.toml: ${String(tomlVersion)}`
	);
	process.exit(1);
}

if (pkgVersion !== tomlVersion) {
	console.error(
		`Version mismatch: package.json has "${pkgVersion}" but gui/plugin.toml has "${tomlVersion}"`
	);
	process.exit(1);
}

const tagArgIndex = process.argv.indexOf("--tag");
const tagArg = tagArgIndex !== -1 ? process.argv[tagArgIndex + 1] : undefined;

if (tagArg !== undefined) {
	const expectedTag = `v${pkgVersion}`;

	if (tagArg !== expectedTag) {
		console.error(
			`Tag mismatch: expected "${expectedTag}" for version "${pkgVersion}", got "${tagArg}"`
		);
		process.exit(1);
	}
}

console.log(`Version check passed: ${pkgVersion}`);
