import {
    calcResize,
    loadVideo,
    getCanvas,
    emitEvent,
    requestIdleCB,
    canvToBlob,
} from "./helpers";
import { removeBlurryStart } from "./style";
import { STATUSES } from "../constants.js";
import {
    debugEvent,
    debugVideo,
    debugModeChange,
    debugTick,
    debugSceneCost,
    isDebug,
} from "./debug.js";

const FRAME_RATE = 1000 / 25; // 25 fps

// threshold for number of consecutive frames that need to be negative for the image to be considered negative
// two, not one, so a single missed detection can't uncover anything
const NEGATIVE_THRESHOLD = 2;
// clear results older than this (in video seconds) no longer describe what's on screen.
// Slow devices can't detect within the minimum, so the window stretches to the measured
// detection time, up to the maximum; cuts to a new scene re-blur regardless.
const STALE_FRAME_SECONDS = 0.5;
const MAX_STALE_FRAME_SECONDS = 2;
const STALE_LATENCY_MARGIN = 1.5;
const FRAME_RESPONSE_TIMEOUT = 5000;
const PAUSED_CHECK_RETRIES = 50;
const HAVE_CURRENT_DATA = 2;
// frames are shrunk to this size to cheaply compare them for scene changes
const SCENE_WIDTH = 32;
const SCENE_HEIGHT = 18;
// average per-pixel brightness change (0-255) that counts as a new scene;
// high enough that pans, lighting shifts and moving subjects don't trigger it, only real cuts
const SCENE_CHANGE_THRESHOLD = 40;
// a face box grows by these multiples of its own size to cover the hair, shoulders and
// motion between detections, then extends down to the bottom of the frame to cover the body
const REGION_PAD_X = 1;
const REGION_PAD_TOP = 0.6;
// boxes from the previous detection are kept alongside the latest to cover a moving person
const REGION_HISTORY = 2;
/**
 * How much of a video is covered.
 * FULL: the whole video is blurred (unchecked, or nsfw, which the model can't localize).
 * REGIONS: only the areas around detected faces are blurred.
 * NONE: nothing is blurred.
 */
const BLUR_MODES = {
    FULL: "FULL",
    REGIONS: "REGIONS",
    NONE: "NONE",
};
/**
 * Object containing the possible results of image processing.
 * @typedef {Object} RESULTS
 * @property {string} CLEAR - Indicates that the image is clear and safe to display.
 * @property {string} NSFW - Indicates that the image contains NSFW content and should be blurred.
 * @property {string} FACE - Indicates that the image contains a face and should be blurred.
 * @property {string} ERROR - Indicates that an error occurred during processing.
 */
const RESULTS = {
    CLEAR: "CLEAR",
    NSFW: "NSFW",
    FACE: "FACE",
    ERROR: "ERROR",
};

let activeFrame = false;
let canv, ctx, sceneCtx;
// smoothed time from drawing a frame to getting its result, in seconds
let detectionLatency = 0;
// smoothed time one scene check takes, in ms; checks are spaced so they take at most
// 1 / SCENE_CHECK_SHARE of the time (every frame on fast devices, ~10 a second on slow ones)
let sceneCheckCost = 0;
const SCENE_CHECK_SHARE = 8;

const staleWindow = () =>
    Math.min(
        MAX_STALE_FRAME_SECONDS,
        Math.max(STALE_FRAME_SECONDS, detectionLatency * STALE_LATENCY_MARGIN)
    );

const processImage = (node, STATUSES) => {
    try {
        node.dataset.HBstatus = STATUSES.PROCESSING;
        chrome.runtime.sendMessage(
            {
                type: "imageDetection",
                image: {
                    src: node.src,
                    width: node.width || node.naturalWidth,
                    height: node.height || node.naturalHeight,
                },
            },
            (response) => {
                // console.log("HB== handleElementProcessing", response, node)
                removeBlurryStart(node);
                if (response.type === "error") {
                    console.warn("HB==Error while processing image", response);
                    node.dataset.HBstatus = STATUSES.ERROR;
                    return;
                }
                if (response === "face" || response === "nsfw") {
                    node.dataset.HBstatus = STATUSES.PROCESSED;
                    node.classList.add("hb-blur");
                    node.dataset.HBresult = response;
                } else if (response == false) {
                    node.dataset.HBstatus = STATUSES.PROCESSED;
                    node.classList.remove("hb-blur");
                    delete node.dataset.HBresult;
                } else {
                    console.warn(
                        "HB==Unknown response from processing image",
                        response
                    );
                    node.dataset.HBstatus = STATUSES.ERROR;
                }
            }
        );
    } catch (e) {
        console.log("HB==ERROR", e);
    }
};

const processFrame = async (video, { width, height }) => {
    // nothing drawable yet (e.g. mid-buffer): a blank frame would wrongly read as clear
    if (!video || video.ended || video.readyState < HAVE_CURRENT_DATA) {
        return { result: "skipped" };
    }
    return new Promise(async (resolve, reject) => {
        try {
            const drawStart = performance.now();
            const drawnAt = video.currentTime;
            ctx.drawImage(video, 0, 0, width, height);
            const encodeStart = performance.now();

            const blob = await canvToBlob(canv, {
                type: "image/jpeg",
                quality: 0.6,
            });
            const timing = isDebug && {
                drawMs: Math.round(encodeStart - drawStart),
                encodeMs: Math.round(performance.now() - encodeStart),
                drawnAt,
                canvas: `${canv.width}x${canv.height}`,
                bytes: blob.size,
            };
            let data = URL.createObjectURL(blob);
            // never let a lost response stall detection for the whole tab
            const timeout = setTimeout(() => {
                URL.revokeObjectURL(data);
                resolve({ result: "skipped" });
            }, FRAME_RESPONSE_TIMEOUT);
            chrome.runtime.sendMessage(
                {
                    type: "videoDetection",
                    frame: {
                        data: data,
                        // the time of the drawn frame, not of sending it: encoding can take a while
                        timestamp: drawnAt,
                    },
                },
                (response) => {
                    clearTimeout(timeout);
                    // revoke the object url to free up memory
                    URL.revokeObjectURL(data);
                    resolve(
                        response
                            ? { ...response, timing }
                            : { result: "skipped" }
                    );
                }
            );
        } catch (e) {
            reject(e);
        }
    });
};

// turns a normalized face box [x, y, w, h] into the area to blur: the face, padded, down to the frame's bottom
const faceToRegion = ([x, y, w, h]) => {
    const left = Math.max(0, x - w * REGION_PAD_X);
    const right = Math.min(1, x + w * (1 + REGION_PAD_X));
    const top = Math.max(0, y - h * REGION_PAD_TOP);
    return { left, top, width: right - left, height: 1 - top };
};

// the rectangle the video's picture is drawn in, accounting for borders, padding and letterboxing
const getPictureRect = (video) => {
    const rect = video.getBoundingClientRect();
    const style = getComputedStyle(video);
    const px = (prop) => parseFloat(style[prop]) || 0;
    const boxLeft = rect.left + video.clientLeft + px("paddingLeft");
    const boxTop = rect.top + video.clientTop + px("paddingTop");
    const boxWidth = Math.max(
        0,
        video.clientWidth - px("paddingLeft") - px("paddingRight")
    );
    const boxHeight = Math.max(
        0,
        video.clientHeight - px("paddingTop") - px("paddingBottom")
    );
    const { videoWidth, videoHeight } = video;
    if (!videoWidth || !videoHeight || style.objectFit === "fill") {
        return {
            left: boxLeft,
            top: boxTop,
            width: boxWidth,
            height: boxHeight,
        };
    }
    const fit =
        style.objectFit === "cover"
            ? Math.max
            : style.objectFit === "none"
              ? () => 1
              : Math.min;
    const scale = fit(boxWidth / videoWidth, boxHeight / videoHeight);
    const width = videoWidth * scale;
    const height = videoHeight * scale;
    return {
        left: boxLeft + (boxWidth - width) / 2,
        top: boxTop + (boxHeight - height) / 2,
        width,
        height,
    };
};

const removeRegionLayer = (video) => {
    video.HBregionLayer?.remove();
    video.HBregionLayer = null;
};

// the layer sits next to the video so it scrolls, clips and stacks with it
const getRegionLayer = (video) => {
    let layer = video.HBregionLayer;
    if (layer && layer.previousElementSibling !== video) {
        removeRegionLayer(video);
        layer = null;
    }
    if (!layer) {
        layer = document.createElement("div");
        layer.className = "hb-region-layer";
        video.after(layer);
        video.HBregionLayer = layer;
        layer.HBregionsKey = null;
    }
    return layer;
};

const renderRegions = (video) => {
    const layer = getRegionLayer(video);
    const key = JSON.stringify(video.HBregions);
    if (layer.HBregionsKey === key) return;
    layer.HBregionsKey = key;
    layer.replaceChildren(
        ...video.HBregions.map(({ left, top, width, height }) => {
            const region = document.createElement("div");
            region.className = "hb-region";
            region.style.left = `${left * 100}%`;
            region.style.top = `${top * 100}%`;
            region.style.width = `${width * 100}%`;
            region.style.height = `${height * 100}%`;
            return region;
        })
    );
};

const positionRegionLayer = (video) => {
    const layer = video.HBregionLayer;
    const picture = getPictureRect(video);
    // the layer's rect is its containing block's origin plus its offset, whatever that block is
    const current = layer.getBoundingClientRect();
    const originLeft = current.left - (parseFloat(layer.style.left) || 0);
    const originTop = current.top - (parseFloat(layer.style.top) || 0);
    layer.style.left = `${picture.left - originLeft}px`;
    layer.style.top = `${picture.top - originTop}px`;
    layer.style.width = `${picture.width}px`;
    layer.style.height = `${picture.height}px`;
    const zIndex = getComputedStyle(video).zIndex;
    layer.style.zIndex = zIndex === "auto" ? "" : zIndex;
};

// keeps the region layer over the video while it's shown, playing or not
const trackRegions = (video) => {
    if (video.HBregionRafId) return;
    const step = () => {
        video.HBregionRafId = null;
        if (
            video.HBblurMode !== BLUR_MODES.REGIONS ||
            !video.isConnected ||
            video.dataset.HBstatus === STATUSES.DISABLED
        ) {
            removeRegionLayer(video);
            return;
        }
        // a fullscreen video hides its siblings, so fall back to covering all of it
        if (document.fullscreenElement === video) {
            removeRegionLayer(video);
            video.classList.add("hb-blur");
        } else {
            video.classList.remove("hb-blur");
            renderRegions(video);
            positionRegionLayer(video);
        }
        video.HBregionRafId = requestAnimationFrame(step);
    };
    step();
};

const setBlurMode = (video, mode, reason) => {
    debugModeChange(video, mode, reason);
    video.HBblurMode = mode;
    if (mode === BLUR_MODES.FULL) {
        video.classList.add("hb-blur");
    } else if (mode === BLUR_MODES.NONE) {
        video.classList.remove("hb-blur");
    }
    if (mode === BLUR_MODES.REGIONS) {
        trackRegions(video);
    } else {
        removeRegionLayer(video);
    }
};

const checkFrame = (video, dims) => {
    activeFrame = true;
    const capturedWhilePaused = video.paused;
    const capturedScene = video.HBscene;
    const sentAt = performance.now();
    processFrame(video, dims)
        .then(({ result, regions, timestamp, inferMs, timing, nsfwScores }) => {
            if (result !== "skipped" && result !== "error") {
                const latency = (performance.now() - sentAt) / 1000;
                detectionLatency = detectionLatency
                    ? detectionLatency * 0.8 + latency * 0.2
                    : latency;
            }
            if (result === "error") {
                throw new Error("HB==Error from processFrame");
            }

            // if frame was skipped, don't process it
            if (result === "skipped") {
                return;
            }

            // a positive is never too old to act on, but a clear result has to describe what's on screen now,
            // so it can't come from before the latest scene change
            const isPositive = result === "nsfw" || result === "face";
            const isFresh =
                video.HBscene === capturedScene &&
                Math.abs(video.currentTime - timestamp) <= staleWindow();
            if (isDebug) {
                debugEvent("detect", {
                    ...debugVideo(video),
                    result,
                    roundtripMs: Math.round(performance.now() - sentAt),
                    inferMs,
                    nsfwScores,
                    ...timing,
                    age: +(video.currentTime - timestamp).toFixed(3),
                    ageSinceDraw:
                        timing &&
                        +(video.currentTime - timing.drawnAt).toFixed(3),
                    sceneChanged: video.HBscene !== capturedScene,
                    fresh: isFresh,
                    staleWindow: +staleWindow().toFixed(2),
                    dropped: !isPositive && !isFresh,
                    paused: video.paused,
                });
            }
            if (!isPositive && !isFresh) {
                return;
            }

            // a paused frame can't change, so one clear check of it is conclusive
            const isConclusive =
                capturedWhilePaused &&
                video.paused &&
                video.currentTime === timestamp;

            // process the result
            processVideoDetections(result, video, {
                regions,
                isFresh,
                isConclusive,
            });
        })
        .catch((error) => {
            console.log("HB==Video detection loop error", error, video);
            video.dataset.HBerrored =
                parseInt(video.dataset.HBerrored ?? 0) + 1;
        })
        .finally(() => {
            activeFrame = false;
        });
};

// the loop only samples playing video, so check the frame left on screen when it stops
const checkPausedFrame = (video, attempt = 0) => {
    if (
        !video.paused ||
        video.seeking ||
        !video.HBdims ||
        video.dataset.HBstatus === STATUSES.DISABLED
    ) {
        return;
    }
    if (activeFrame) {
        if (attempt < PAUSED_CHECK_RETRIES) {
            setTimeout(() => checkPausedFrame(video, attempt + 1), FRAME_RATE);
        }
        return;
    }
    checkFrame(video, video.HBdims);
};

// fail closed: cover the video whenever its picture may change before it's been checked
const blurUntilCleared = (video, reason) => {
    if (video.dataset.HBstatus === STATUSES.DISABLED) return;
    video.HBscene = (video.HBscene ?? 0) + 1;
    video.HBcheckedCount = 0;
    video.HBclearCount = 0;
    video.HBregionHistory = [];
    setBlurMode(video, BLUR_MODES.FULL, reason);
};

// detection is far slower than playback, so blur on any cut to a new scene until the detector has seen it
const watchForSceneChange = (video) => {
    if (video.readyState < HAVE_CURRENT_DATA) return;
    // the screen refreshes faster than most video, so skip until a new frame is up
    if (video.requestVideoFrameCallback) {
        if (!video.HBframeWatch) {
            video.HBframeWatch = true;
            const onFrame = () => {
                video.HBframeCount = (video.HBframeCount ?? 0) + 1;
                video.requestVideoFrameCallback(onFrame);
            };
            video.requestVideoFrameCallback(onFrame);
        }
        if (video.HBframeCount === video.HBsceneFrame) return;
    }
    // on slow devices, keep the check to a small share of the main thread
    const now = performance.now();
    if (
        now - (video.HBsceneCheckedAt ?? 0) <
        sceneCheckCost * SCENE_CHECK_SHARE
    ) {
        return;
    }
    video.HBsceneFrame = video.HBframeCount;
    video.HBsceneCheckedAt = now;
    const started = performance.now();
    try {
        if (!sceneCtx) {
            // no willReadFrequently: that keeps the canvas in software, so every draw would copy
            // the full-size video frame off the GPU; this way only the tiny result is read back
            sceneCtx = getCanvas(SCENE_WIDTH, SCENE_HEIGHT, true).getContext(
                "2d"
            );
        }
        sceneCtx.drawImage(video, 0, 0, SCENE_WIDTH, SCENE_HEIGHT);
        const { data } = sceneCtx.getImageData(0, 0, SCENE_WIDTH, SCENE_HEIGHT);
        const prevSignature = video.HBsignature;
        const signature = new Uint8Array(SCENE_WIDTH * SCENE_HEIGHT);
        let totalDiff = 0;
        for (let i = 0; i < signature.length; i++) {
            const p = i * 4;
            signature[i] =
                (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
            if (prevSignature) {
                totalDiff += Math.abs(signature[i] - prevSignature[i]);
            }
        }
        video.HBsignature = signature;
        if (
            prevSignature &&
            totalDiff / signature.length > SCENE_CHANGE_THRESHOLD
        ) {
            if (isDebug) {
                debugEvent("scene", {
                    ...debugVideo(video),
                    diff: Math.round(totalDiff / signature.length),
                    at: video.currentTime,
                });
            }
            blurUntilCleared(video, "scene-cut");
        }
    } catch (e) {
        // unreadable (e.g. cross-origin) frames also fail detection, which is counted there
    }
    const cost = performance.now() - started;
    sceneCheckCost = sceneCheckCost * 0.9 + cost * 0.1;
    if (isDebug) debugSceneCost(video, cost);
};

const videoDetectionLoop = async (video, { width, height }) => {
    // get the current timestamp
    const currTime = performance.now();

    if (!video?.HBprevTime) {
        video.HBprevTime = currTime;
    }

    // calculate the time difference
    const diffTime = currTime - video.HBprevTime;

    if (video.dataset.HBstatus === STATUSES.DISABLED) {
        video.classList.remove("hb-blur");
        removeRegionLayer(video);
    }
    const isActive =
        !video.ended &&
        !video.paused &&
        video.dataset.HBstatus !== STATUSES.DISABLED;
    // runs every animation frame, unlike detection, so a cut is covered almost as soon as it's painted
    if (isActive) {
        watchForSceneChange(video);
    }
    debugTick(video);
    if (isActive && diffTime >= FRAME_RATE) {
        // store the current timestamp
        video.HBprevTime = currTime;

        if (!activeFrame) {
            checkFrame(video, { width, height });
        }
    }

    if (video.dataset.HBerrored > 10) {
        // remove onplay listener
        video.onplay = null;
        cancelAnimationFrame(video.HBrafId);
        video.removeAttribute("crossorigin");
        return;
    }
    if (!video.paused) {
        video.HBrafId = requestAnimationFrame(() =>
            videoDetectionLoop(video, { width, height })
        );
    } else {
        video.onplay = () => {
            video.HBrafId = requestAnimationFrame(() =>
                videoDetectionLoop(video, { width, height })
            );
        };
    }
};
const processVideo = async (node) => {
    try {
        // pre-blur: nothing is shown until a frame has been checked
        blurUntilCleared(node, "start");
        if (!node.HBlistening) {
            node.HBlistening = true;
            ["seeking", "waiting", "emptied"].forEach((type) =>
                node.addEventListener(type, () => blurUntilCleared(node, type))
            );
            ["pause", "seeked", "loadeddata"].forEach((type) =>
                node.addEventListener(type, () => checkPausedFrame(node))
            );
        }
        // a src change re-processes the node, so stop the previous loop
        cancelAnimationFrame(node.HBrafId);

        node.dataset.HBstatus = STATUSES.LOADING;
        await loadVideo(node);
        node.dataset.HBstatus = STATUSES.PROCESSING;
        const { newWidth, newHeight } = calcResize(
            node.videoWidth ?? node.clientWidth,
            node.videoHeight ?? node.clientHeight,
            "video"
        );
        if (!canv) {
            canv = getCanvas(newWidth, newHeight, true);
            ctx = canv.getContext("2d", {
                alpha: false,
                willReadFrequently: true,
            });
        }
        // set the width and height of the video
        node.width = newWidth;
        node.height = newHeight;
        node.HBdims = { width: newWidth, height: newHeight };

        if (canv.width !== newWidth || canv.height !== newHeight) {
            canv.width = newWidth;
            canv.height = newHeight;
        }

        removeBlurryStart(node);

        // start the video detection loop but don't block the main thread
        requestIdleCB(() => {
            videoDetectionLoop(node, { width: newWidth, height: newHeight });
            checkPausedFrame(node);
        });
    } catch (e) {
        console.log("HB== processVideo error", e);
    }
};

const processVideoDetections = (
    result,
    video,
    { regions = [], isFresh = true, isConclusive = false } = {}
) => {
    if (result === "nsfw") {
        video.dataset.HBresult = RESULTS.NSFW;
        video.HBcheckedCount = 0;
        video.HBclearCount = 0;
        setBlurMode(video, BLUR_MODES.FULL, "nsfw");
        return;
    }

    if (result === "face") {
        video.dataset.HBresult = RESULTS.FACE;
        // boxes from an older frame may no longer line up with the person, so cover everything
        if (!isFresh || !regions.length) {
            video.HBcheckedCount = 0;
            video.HBclearCount = 0;
            setBlurMode(
                video,
                BLUR_MODES.FULL,
                isFresh ? "face-no-regions" : "face-stale"
            );
            return;
        }
        video.HBregionHistory = [
            regions.map(faceToRegion),
            ...(video.HBregionHistory ?? []),
        ].slice(0, REGION_HISTORY);
        video.HBregions = video.HBregionHistory.flat();
        video.HBclearCount = 0;
    } else {
        video.dataset.HBresult = RESULTS.CLEAR;
        video.HBclearCount = isConclusive
            ? NEGATIVE_THRESHOLD
            : (video.HBclearCount ?? 0) + 1;
    }
    // frames confirmed free of nsfw, whether or not they had faces
    video.HBcheckedCount = isConclusive
        ? NEGATIVE_THRESHOLD
        : (video.HBcheckedCount ?? 0) + 1;

    // keep the full blur (fail closed) until enough frames show nothing outside the regions
    if (
        video.HBblurMode === BLUR_MODES.FULL &&
        video.HBcheckedCount < NEGATIVE_THRESHOLD
    ) {
        return;
    }
    // a missed detection or two doesn't uncover a person, only a run of clear frames does
    if (video.HBclearCount >= NEGATIVE_THRESHOLD) {
        video.HBregionHistory = [];
        setBlurMode(video, BLUR_MODES.NONE, "clear");
    } else if (result === "face" || video.HBblurMode === BLUR_MODES.REGIONS) {
        setBlurMode(video, BLUR_MODES.REGIONS, result);
    }
};
export { processImage, processVideo };
