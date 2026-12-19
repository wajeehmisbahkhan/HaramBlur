// Debug server for testing the extension on another device on the same network.
// - Rebuilds the debug extension whenever src/ changes and serves it to the sync script
// - Collects telemetry from the debug extension into debug/logs/<build>.jsonl
// - Serves a test page that plays the clips in debug/videos/ on a loop
//
// Usage: node debug/server.mjs   then open the printed URL on the other device.
// Endpoints: /test/  /summary[?build=&since=]  /sync.sh  /build-id  /build.tar.gz
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, serverUrl, PORT } from "./build.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const logsDir = path.join(here, "logs");
const videosDir = path.join(here, "videos");
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(videosDir, { recursive: true });

let current = null; // { buildId, tarball }
let synced = null; // build id the device last reported having on disk
const events = new Map(); // build id -> events, for summaries

const rebuild = () => {
    try {
        const t = Date.now();
        current = build();
        log(`built ${current.buildId} in ${Date.now() - t}ms`);
    } catch (e) {
        log(`BUILD FAILED: ${e.message}`);
    }
};

const log = (msg) => console.log(`[${new Date().toLocaleTimeString()}] ${msg}`);

// ---- summaries ----

const pct = (sorted, p) =>
    sorted.length
        ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
        : null;
const stats = (values) => {
    const sorted = values.filter((v) => v != null).sort((a, b) => a - b);
    return {
        n: sorted.length,
        p50: pct(sorted, 0.5),
        p90: pct(sorted, 0.9),
        max: sorted.at(-1) ?? null,
    };
};

const summarize = (list) => {
    const hello = list.filter((e) => e.type === "hello").at(-1) ?? null;
    const clipOf = (e) => e.clip || e.video || "?";
    const playingDetects = list.filter(
        (e) => e.type === "detect" && !e.paused && e.result !== "skipped"
    );
    const clears = playingDetects.filter(
        (e) => e.result !== "nsfw" && e.result !== "face"
    );
    const perClip = {};
    const addTime = (key, ms) => {
        const clip = (perClip[key] ??= {
            FULL: 0,
            REGIONS: 0,
            NONE: 0,
            fullBlurs: {},
        });
        for (const [mode, v] of Object.entries(ms)) clip[mode] += v;
    };
    const total = { FULL: 0, REGIONS: 0, NONE: 0 };
    let sceneMs = 0;
    let sceneChecks = 0;
    for (const e of list.filter((e) => e.type === "modeTime")) {
        const key = clipOf(e);
        addTime(key, e.ms);
        for (const [mode, v] of Object.entries(e.ms)) total[mode] += v;
        sceneMs += e.sceneCheckMs ?? 0;
        sceneChecks += e.sceneChecks ?? 0;
    }
    const fullReasons = {};
    for (const e of list.filter((e) => e.type === "mode" && e.to === "FULL")) {
        fullReasons[e.reason] = (fullReasons[e.reason] ?? 0) + 1;
        const key = clipOf(e);
        addTime(key, {});
        perClip[key].fullBlurs[e.reason] =
            (perClip[key].fullBlurs[e.reason] ?? 0) + 1;
    }
    const share = (t) => {
        const sum = t.FULL + t.REGIONS + t.NONE;
        if (!sum) return null;
        return {
            seconds: Math.round(sum / 1000),
            full: `${Math.round((100 * t.FULL) / sum)}%`,
            regions: `${Math.round((100 * t.REGIONS) / sum)}%`,
            none: `${Math.round((100 * t.NONE) / sum)}%`,
        };
    };
    return {
        device: hello && {
            userAgent: hello.userAgent,
            cores: hello.cores,
            memoryGb: hello.memoryGb,
            backend: hello.backend,
        },
        detections: playingDetects.length,
        roundtripMs: stats(playingDetects.map((e) => e.roundtripMs)),
        inferMs: stats(playingDetects.map((e) => e.inferMs)),
        resultAgeSeconds: stats(playingDetects.map((e) => e.age)),
        clearResultsDroppedAsStale: `${clears.filter((e) => e.dropped).length}/${clears.length}`,
        sceneCuts: list.filter((e) => e.type === "scene").length,
        sceneCheckAvgMs: sceneChecks
            ? +(sceneMs / sceneChecks).toFixed(2)
            : null,
        timeWhilePlaying: share(total),
        fullBlurReasons: fullReasons,
        perClip: Object.fromEntries(
            Object.entries(perClip).map(([k, v]) => [
                k,
                { ...share(v), fullBlurs: v.fullBlurs },
            ])
        ),
    };
};

const latestBuildWithEvents = () => {
    let best = null;
    for (const [build, list] of events) {
        const t = list.at(-1)?.t ?? 0;
        if (!best || t > best.t) best = { build, t };
    }
    return best?.build ?? null;
};

const loadLogs = () => {
    for (const file of fs.readdirSync(logsDir)) {
        if (!file.endsWith(".jsonl")) continue;
        const list = fs
            .readFileSync(path.join(logsDir, file), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line));
        if (list.length) events.set(list[0].build, list);
    }
};

// ---- http ----

const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Private-Network": "true",
    "Cache-Control": "no-store",
};

const send = (res, status, body, type = "text/plain") => {
    res.writeHead(status, { ...CORS, "Content-Type": type });
    res.end(body);
};

const sendFile = (req, res, file, type) => {
    let stat;
    try {
        stat = fs.statSync(file);
    } catch (e) {
        return send(res, 404, "not found");
    }
    // videos need range requests to play and seek
    const range = /bytes=(\d*)-(\d*)/.exec(req.headers.range ?? "");
    if (range) {
        const start = range[1] ? Number(range[1]) : 0;
        const end = range[2] ? Number(range[2]) : stat.size - 1;
        res.writeHead(206, {
            ...CORS,
            "Content-Type": type,
            "Content-Length": end - start + 1,
            "Content-Range": `bytes ${start}-${end}/${stat.size}`,
            "Accept-Ranges": "bytes",
        });
        fs.createReadStream(file, { start, end }).pipe(res);
        return;
    }
    res.writeHead(200, {
        ...CORS,
        "Content-Type": type,
        "Content-Length": stat.size,
        "Accept-Ranges": "bytes",
    });
    fs.createReadStream(file).pipe(res);
};

const readBody = (req) =>
    new Promise((resolve, reject) => {
        let body = "";
        req.on("data", (chunk) => {
            body += chunk;
            if (body.length > 20e6) req.destroy();
        });
        req.on("end", () => resolve(body));
        req.on("error", reject);
    });

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
        if (req.method === "OPTIONS") return send(res, 204, "");

        if (req.method === "POST" && url.pathname === "/log") {
            const {
                build,
                session,
                events: batch,
            } = JSON.parse(await readBody(req));
            const safeBuild = String(build).replace(/[^\w.+-]/g, "_");
            const lines = batch.map((e) => ({ build, session, ...e }));
            fs.appendFileSync(
                path.join(logsDir, `${safeBuild}.jsonl`),
                lines.map((l) => JSON.stringify(l)).join("\n") + "\n"
            );
            if (!events.has(build)) events.set(build, []);
            events.get(build).push(...lines);
            return send(res, 204, "");
        }

        if (req.method === "POST" && url.pathname === "/diag") {
            const body = await readBody(req);
            fs.writeFileSync(path.join(logsDir, "diag.txt"), body);
            log(`diagnostics received:\n${body}`);
            return send(res, 204, "");
        }

        if (req.method === "POST" && url.pathname === "/synced") {
            synced = url.searchParams.get("build");
            log(`device synced ${synced}`);
            return send(res, 204, "");
        }

        if (url.pathname === "/build-id") {
            return send(res, current ? 200 : 503, current?.buildId ?? "");
        }
        if (url.pathname === "/build.tar.gz") {
            return sendFile(req, res, current.tarball, "application/gzip");
        }
        if (url.pathname === "/status") {
            return send(
                res,
                200,
                JSON.stringify({ build: current?.buildId, synced }),
                "application/json"
            );
        }
        if (url.pathname === "/sync.sh") {
            const script = fs
                .readFileSync(path.join(here, "sync.sh"), "utf8")
                .replace("__SERVER__", serverUrl());
            return send(res, 200, script, "text/x-shellscript");
        }
        if (url.pathname === "/summary") {
            const build =
                url.searchParams.get("build") || latestBuildWithEvents();
            const since = Number(url.searchParams.get("since") || 0);
            const list = (events.get(build) ?? []).filter((e) => e.t >= since);
            return send(
                res,
                200,
                JSON.stringify({ build, ...summarize(list) }, null, 2),
                "application/json"
            );
        }
        if (url.pathname === "/" || url.pathname === "/test") {
            res.writeHead(302, { Location: "/test/" });
            return res.end();
        }
        if (url.pathname === "/test/") {
            return sendFile(
                req,
                res,
                path.join(here, "test/index.html"),
                "text/html"
            );
        }
        if (url.pathname === "/test/videos.json") {
            const videos = fs
                .readdirSync(videosDir)
                .filter((f) => /\.(mp4|webm)$/i.test(f))
                .sort();
            return send(res, 200, JSON.stringify(videos), "application/json");
        }
        if (url.pathname.startsWith("/videos/")) {
            const name = path.basename(decodeURIComponent(url.pathname));
            const type = name.endsWith(".webm") ? "video/webm" : "video/mp4";
            return sendFile(req, res, path.join(videosDir, name), type);
        }
        send(res, 404, "not found");
    } catch (e) {
        log(`error on ${req.method} ${url.pathname}: ${e.message}`);
        if (!res.headersSent) send(res, 500, e.message);
    }
});

// ---- rebuild on change ----

let rebuildTimer = null;
const scheduleRebuild = () => {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(rebuild, 500);
};
fs.watch(path.join(root, "src"), { recursive: true }, (_, file) => {
    if (file && !file.includes("debug-build")) scheduleRebuild();
});
fs.watch(path.join(root, "manifest.json"), scheduleRebuild);

// ---- periodic one-line report ----

let lastReport = 0;
setInterval(() => {
    const build = latestBuildWithEvents();
    if (!build) return;
    const list = events.get(build);
    if (list.at(-1).t <= lastReport) return;
    lastReport = list.at(-1).t;
    const s = summarize(list.filter((e) => e.t >= Date.now() - 30000));
    log(
        `last 30s on ${build}: ${s.detections} detections, roundtrip p50 ${s.roundtripMs.p50}ms p90 ${s.roundtripMs.p90}ms, ` +
            `stale drops ${s.clearResultsDroppedAsStale}, blurred full ${s.timeWhilePlaying?.full ?? "-"} regions ${s.timeWhilePlaying?.regions ?? "-"}`
    );
}, 10000);

loadLogs();
rebuild();
server.listen(PORT, "0.0.0.0", () => {
    const base = serverUrl();
    log(`debug server on ${base}`);
    log(`test page: ${base}/test/`);
    log(
        `on the Chromebook's Linux terminal: curl -fsSO ${base}/sync.sh && bash sync.sh`
    );
});
