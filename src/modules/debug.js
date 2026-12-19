// Debug-build-only telemetry for the content script. In release builds __HB_DEBUG__ is false,
// so every call below is a no-op and the bundler drops the bodies.
// Events go to the offscreen document, which forwards them to the debug server.
const DEBUG = __HB_DEBUG__;

let buffer = [];
let flushTimer = null;
let nextVideoId = 1;

const flush = () => {
    flushTimer = null;
    if (!buffer.length) return;
    const events = buffer;
    buffer = [];
    try {
        chrome.runtime.sendMessage({ type: "hbDebug", events });
    } catch (e) {
        // the extension was reloaded under us; this page's script is orphaned
    }
};

export const debugEvent = (type, data = {}) => {
    if (!DEBUG) return;
    buffer.push({ t: Date.now(), src: "content", type, ...data });
    if (!flushTimer) flushTimer = setTimeout(flush, 1000);
};

export const debugVideoId = (video) => {
    if (!DEBUG) return null;
    if (!video.HBdebugId) {
        video.HBdebugId = `${location.host}#${nextVideoId++}`;
    }
    return video.HBdebugId;
};

// identifies what's playing: the element id plus the file name of its current source,
// since players reuse one element for many videos
export const debugVideo = (video) => {
    if (!DEBUG) return {};
    const src = video.currentSrc || video.src || "";
    return {
        video: debugVideoId(video),
        clip: decodeURIComponent(src.split(/[?#]/)[0].split("/").pop() || ""),
        page: location.host,
    };
};

// accumulates time spent in a blur mode while the video plays, reported every few seconds
export const debugModeChange = (video, mode, reason) => {
    if (!DEBUG) return;
    const now = performance.now();
    accrue(video, now);
    if (video.HBdebugMode !== mode) {
        debugEvent("mode", {
            ...debugVideo(video),
            from: video.HBdebugMode ?? null,
            to: mode,
            reason,
            at: video.currentTime,
        });
    }
    video.HBdebugMode = mode;
};

const accrue = (video, now) => {
    const stats = (video.HBdebugStats ??= {
        since: now,
        playing: { FULL: 0, REGIONS: 0, NONE: 0 },
    });
    // gaps between animation frames show how blocked the page's main thread is
    if (video.HBdebugLast !== undefined) {
        const gap = now - video.HBdebugLast;
        stats.maxGapMs = Math.max(stats.maxGapMs ?? 0, gap);
        if (gap > 100) stats.longGaps = (stats.longGaps ?? 0) + 1;
        stats.frames = (stats.frames ?? 0) + 1;
    }
    if (video.HBdebugLast !== undefined && video.HBdebugMode) {
        if (!video.paused && !video.ended) {
            stats.playing[video.HBdebugMode] += now - video.HBdebugLast;
        }
    }
    video.HBdebugLast = now;
    if (now - stats.since >= 5000) {
        debugEvent("modeTime", {
            ...debugVideo(video),
            ms: Object.fromEntries(
                Object.entries(stats.playing).map(([k, v]) => [
                    k,
                    Math.round(v),
                ])
            ),
            sceneCheckMs: Math.round(video.HBdebugSceneMs ?? 0),
            sceneChecks: video.HBdebugSceneChecks ?? 0,
            rafFrames: stats.frames ?? 0,
            rafMaxGapMs: Math.round(stats.maxGapMs ?? 0),
            rafGapsOver100ms: stats.longGaps ?? 0,
            droppedVideoFrames:
                video.getVideoPlaybackQuality?.().droppedVideoFrames,
        });
        video.HBdebugStats = {
            since: now,
            playing: { FULL: 0, REGIONS: 0, NONE: 0 },
        };
        video.HBdebugSceneMs = 0;
        video.HBdebugSceneChecks = 0;
    }
};

// called every animation frame so time is credited even when the mode doesn't change
export const debugTick = (video) => {
    if (!DEBUG) return;
    accrue(video, performance.now());
};

export const debugSceneCost = (video, ms) => {
    if (!DEBUG) return;
    video.HBdebugSceneMs = (video.HBdebugSceneMs ?? 0) + ms;
    video.HBdebugSceneChecks = (video.HBdebugSceneChecks ?? 0) + 1;
};

export const isDebug = DEBUG;
