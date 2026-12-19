// Builds the debug extension into debug/out/build and packs it as debug/out/build.tar.gz.
// The debug build reports telemetry to the debug server and reloads itself when the
// Chromebook's sync script drops a newer build on disk. Never upload it to the store.
//
// Usage: node debug/build.mjs   (HB_DEBUG_SERVER=http://host:port to override the address)
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outRoot = path.join(root, "debug/out");
const out = path.join(outRoot, "build");

export const PORT = Number(process.env.HB_DEBUG_PORT || 8787);

export const lanAddress = () => {
    for (const iface of ["en0", "en1"]) {
        try {
            const ip = execFileSync("ipconfig", ["getifaddr", iface])
                .toString()
                .trim();
            if (ip) return ip;
        } catch (e) {
            // interface has no address
        }
    }
    throw new Error("No LAN address found; set HB_DEBUG_SERVER");
};

export const serverUrl = () =>
    process.env.HB_DEBUG_SERVER || `http://${lanAddress()}:${PORT}`;

// files that make up the extension, mirroring the release script in package.json
const FILES = [
    "manifest.json",
    "src/assets",
    "src/background.js",
    "src/constants.js",
    "src/translations.js",
    "src/popup.html",
    "src/popup.js",
    "src/offscreen.html",
    "src/offscreen.js",
    "src/modules",
    "tfjs",
];

export const build = () => {
    const server = serverUrl();
    const git = (...args) =>
        execFileSync("git", args, { cwd: root }).toString().trim();
    const dirty = git("status", "--porcelain") ? "-dirty" : "";
    const buildId = `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}-${git("rev-parse", "--short", "HEAD")}${dirty}`;

    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out, { recursive: true });

    execFileSync("npx", ["vite", "build", "--logLevel", "warn"], {
        cwd: root,
        stdio: "inherit",
        env: {
            ...process.env,
            HB_DEBUG: "1",
            HB_OUT_DIR: path.join(out, "dist"),
        },
    });

    for (const file of FILES) {
        fs.cpSync(path.join(root, file), path.join(out, file), {
            recursive: true,
        });
    }

    const manifestPath = path.join(out, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    manifest.name = `${manifest.name} (debug)`;
    manifest.action.default_title = "HaramBlur (debug)";
    manifest.version_name = `${manifest.version} debug ${buildId}`;
    manifest.host_permissions = [`${server}/*`];
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 4));

    // HB_DEBUG has to exist before offscreen.js runs, so it's a classic script ahead of it
    fs.writeFileSync(
        path.join(out, "src/debug-config.js"),
        `globalThis.HB_DEBUG = ${JSON.stringify({ server, build: buildId })};\n`
    );
    const offscreenPath = path.join(out, "src/offscreen.html");
    fs.writeFileSync(
        offscreenPath,
        `<script src="debug-config.js"></script>\n${fs.readFileSync(offscreenPath, "utf8")}`
    );
    fs.writeFileSync(path.join(out, "src/debug-build.txt"), `${buildId}\n`);

    const tarball = path.join(outRoot, "build.tar.gz");
    const tmpTarball = `${tarball}.tmp`;
    execFileSync(
        "tar",
        ["--no-mac-metadata", "-czf", tmpTarball, "-C", out, "."],
        {
            env: { ...process.env, COPYFILE_DISABLE: "1" },
        }
    );
    fs.renameSync(tmpTarball, tarball);
    fs.writeFileSync(path.join(outRoot, "build-id.txt"), `${buildId}\n`);
    return { buildId, server, out, tarball };
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const { buildId, server, out } = build();
    console.log(
        `Debug build ${buildId}\n  folder: ${out}\n  server: ${server}`
    );
}
