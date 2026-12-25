import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const SEMVER_RE =
	/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const root = path.resolve(import.meta.dir, "..");
const pkgPath = path.resolve(root, "package.json");
const tomlPath = path.resolve(root, "gui/plugin.toml");

function run(cmd: string, args: string[]): string {
	return execFileSync(cmd, args, {
		cwd: root,
		encoding: "utf-8",
		stdio: ["inherit", "pipe", "pipe"],
	}).trim();
}

function runInherited(cmd: string, args: string[]): void {
	execFileSync(cmd, args, {
		cwd: root,
		stdio: "inherit",
	});
}

function computeNextVersion(current: string, bump: string): string {
	if (SEMVER_RE.test(bump)) {
		return bump;
	}

	const match = /^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)/.exec(current);

	if (!match?.groups) {
		throw new Error(`Cannot parse current version "${current}"`);
	}

	const major = Number(match.groups.major);
	const minor = Number(match.groups.minor);
	const patch = Number(match.groups.patch);

	switch (bump) {
		case "major":
			return `${major + 1}.0.0`;
		case "minor":
			return `${major}.${minor + 1}.0`;
		case "patch":
			return `${major}.${minor}.${patch + 1}`;
		default:
			throw new Error(
				`Invalid bump "${bump}". Use patch, minor, major, or an explicit semver (e.g. 1.2.0).`
			);
	}
}

const bumpArg = process.argv[2];

if (!bumpArg) {
	console.error("Usage: bun run release <patch|minor|major|X.Y.Z>");
	process.exit(1);
}

const status = run("git", ["status", "--porcelain"]);

if (status.length > 0) {
	console.error(
		"Working tree is not clean. Commit or stash changes before releasing."
	);
	process.exit(1);
}

const pkgRaw = readFileSync(pkgPath, "utf-8");
const pkg = JSON.parse(pkgRaw) as { version: string };
const nextVersion = computeNextVersion(pkg.version, bumpArg);
const tag = `v${nextVersion}`;

const existingTag = run("git", ["tag", "-l", tag]);

if (existingTag === tag) {
	console.error(`Tag ${tag} already exists.`);
	process.exit(1);
}

const updatedPkg = pkgRaw.replace(
	/(?<prefix>"version"\s*:\s*)"[^"]+"/,
	`$<prefix>"${nextVersion}"`
);

const tomlRaw = readFileSync(tomlPath, "utf-8");
const updatedToml = tomlRaw.replace(
	/^(?<prefix>version\s*=\s*)"[^"]+"/m,
	`$<prefix>"${nextVersion}"`
);

writeFileSync(pkgPath, updatedPkg, "utf-8");
writeFileSync(tomlPath, updatedToml, "utf-8");

console.log(`Updated package.json and gui/plugin.toml to ${nextVersion}`);

runInherited("bun", ["run", "check:version"]);
runInherited("bun", ["run", "check"]);
runInherited("bun", ["run", "typecheck"]);
runInherited("bun", ["run", "typecheck:gui"]);
runInherited("bun", ["test"]);

runInherited("git", ["add", "package.json", "gui/plugin.toml"]);
runInherited("git", ["commit", "-m", `chore(release): ${tag}`]);
runInherited("git", ["tag", "-a", tag, "-m", tag]);

console.log(`\nCreated release commit and tag ${tag}.`);
console.log("Push to trigger npm publish and GitHub Release:");
console.log("  git push origin main --follow-tags");
