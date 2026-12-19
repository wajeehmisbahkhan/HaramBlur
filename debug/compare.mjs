// Compares builds clip by clip from the telemetry logs.
// Usage: node debug/compare.mjs <build> [<build> ...]   (log files in debug/logs)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const logsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "logs");
const q = (values, p) => {
    const v = values.filter((x) => x != null).sort((a, b) => a - b);
    return v.length ? v[Math.min(v.length - 1, Math.floor(v.length * p))] : "-";
};

for (const build of process.argv.slice(2)) {
    const events = fs
        .readFileSync(path.join(logsDir, `${build}.jsonl`), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    // DEVICE=CrOS limits to sessions whose browser matches, e.g. when several devices ran a build
    const device = process.env.DEVICE;
    const sessions = new Set(
        events
            .filter(
                (e) =>
                    e.type === "hello" &&
                    (!device || e.userAgent?.includes(device))
            )
            .map((e) => e.session)
    );
    const clips = {};
    const clip = (name) =>
        (clips[name] ??= {
            detects: [],
            time: { FULL: 0, REGIONS: 0, NONE: 0 },
            scene: [0, 0],
            reasons: {},
        });
    for (const e of events) {
        if (!e.clip || !sessions.has(e.session)) continue;
        const c = clip(e.clip);
        if (e.type === "detect" && e.result !== "skipped" && !e.paused)
            c.detects.push(e);
        if (e.type === "modeTime") {
            for (const [k, v] of Object.entries(e.ms)) c.time[k] += v;
            c.scene[0] += e.sceneCheckMs;
            c.scene[1] += e.sceneChecks;
        }
        if (e.type === "mode" && e.to === "FULL")
            c.reasons[e.reason] = (c.reasons[e.reason] ?? 0) + 1;
    }
    console.log(`\n== ${build}`);
    console.log(
        "clip                 secs  full regions none | rt p50/p90 ms | encode p90 | stale drops | scene ms/check | nsfw hits | full-blur reasons"
    );
    for (const [name, c] of Object.entries(clips).sort()) {
        const total = c.time.FULL + c.time.REGIONS + c.time.NONE || 1;
        const pc = (k) =>
            `${Math.round((100 * c.time[k]) / total)}%`.padStart(5);
        const clears = c.detects.filter(
            (e) => e.result !== "face" && e.result !== "nsfw"
        );
        console.log(
            `${name.padEnd(20)} ${String(Math.round(total / 1000)).padStart(4)} ${pc("FULL")} ${pc("REGIONS")} ${pc("NONE")} |` +
                ` ${q(
                    c.detects.map((e) => e.roundtripMs),
                    0.5
                )}/${q(
                    c.detects.map((e) => e.roundtripMs),
                    0.9
                )} |` +
                ` ${q(
                    c.detects.map((e) => e.encodeMs),
                    0.9
                )} |` +
                ` ${clears.filter((e) => e.dropped).length}/${clears.length} |` +
                ` ${c.scene[1] ? (c.scene[0] / c.scene[1]).toFixed(1) : "-"} (${c.scene[1]}) |` +
                ` ${c.detects.filter((e) => e.result === "nsfw").length}/${c.detects.length} |` +
                ` ${JSON.stringify(c.reasons)}`
        );
    }
}
