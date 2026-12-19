import {
    containsNsfw,
    matchingGenderFaces,
    Detector,
} from "./modules/detector.js";
import Queue from "./modules/queues.js";
import Settings from "./modules/settings.js";
import { startDebug } from "./modules/debug-offscreen.js";

var settings;
var queue;
var detector = new Detector();

const loadModels = async () => {
    try {
        await detector.initHuman();
        // loaded on first use otherwise (nsfwModelClassify), so turning the setting on later works
        if (settings.shouldDetectNsfw()) await detector.initNsfwModel();
        detector.human.events?.addEventListener("error", (e) => {
            chrome.runtime.sendMessage({ type: "reloadExtension" });
        });
    } catch (e) {
        console.log("Error loading models", e);
    }
};

const handleImageDetection = (request, sender, sendResponse) => {
    queue.add(
        request.image,
        (result) => {
            sendResponse(result);
        },
        (error) => {
            error.type = "error";
            sendResponse(error);
        }
    );
};
let activeFrame = false;
let frameImage = new Image();

const handleVideoDetection = async (request, sender, sendResponse) => {
    const { frame } = request;
    const { data, timestamp } = frame;
    if (activeFrame) {
        sendResponse({ result: "skipped" });
        return;
    }
    activeFrame = true;
    const receivedAt = performance.now();
    frameImage.onload = () => {
        detect(frameImage, true)
            .then(({ result, regions, nsfwScores }) => {
                activeFrame = false;
                sendResponse({
                    type: "detectionResult",
                    result,
                    regions,
                    timestamp,
                    nsfwScores,
                    // decode + inference time, to tell model speed apart from messaging overhead
                    inferMs: Math.round(performance.now() - receivedAt),
                });
            })
            .catch((e) => {
                console.log("HB== error in detectImage", e);
                activeFrame = false;
                sendResponse({ result: "error" });
            });
    };
    frameImage.onerror = (e) => {
        console.log("HB== image error", e);
        activeFrame = false;
        sendResponse({ result: "error" });
    };
    frameImage.src = data;
};

const startListening = () => {
    settings.listenForChanges();
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request.type === "imageDetection") {
            handleImageDetection(request, sender, sendResponse);
        }
        if (request.type === "videoDetection") {
            handleVideoDetection(request, sender, sendResponse);
        }
        return true;
    });
};

// resolves to { result: "nsfw" | "face" | false, regions }, where regions are the
// normalized [x, y, width, height] boxes of the matching faces
const detect = async (img, isVideo = false) => {
    if (!settings?.shouldDetect() || !img) return { result: false };
    const tensor = detector.human.tf.browser.fromPixels(img);
    try {
        let nsfwScores;
        if (settings.shouldDetectNsfw()) {
            const nsfwResult = await detector.nsfwModelClassify(tensor);
            // less strict for videos: a single frame of an ordinary scene often reads as "sexy"
            const strictness = settings.getStrictness() * (isVideo ? 0.5 : 1);
            // top classes, so debug builds can show how close frames come to the threshold
            nsfwScores = nsfwResult?.map(
                (c) => `${c.className}:${c.probability.toFixed(2)}`
            );
            // the nsfw model classifies the whole frame, so it has no region to report
            if (containsNsfw(nsfwResult, strictness))
                return { result: "nsfw", nsfwScores };
        }
        if (!settings.shouldDetectGender())
            return { result: false, nsfwScores };
        const predictions = await detector.humanModelClassify(tensor);
        const faces = matchingGenderFaces(
            predictions,
            settings.shouldDetectMale(),
            settings.shouldDetectFemale()
        );
        if (!faces.length) return { result: false, nsfwScores };
        return {
            result: "face",
            regions: faces.map((face) => face.boxRaw),
            nsfwScores,
        };
    } finally {
        detector.human.tf.dispose(tensor);
    }
};

const runDetection = async (img, isVideo = false) =>
    (await detect(img, isVideo)).result;

const init = async () => {
    let _settings = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: "getSettings" }, (settings) => {
            resolve(settings);
        });
    });
    settings = await Settings.init(_settings["hb-settings"]);
    console.log("Settings loaded", settings);
    try {
        await loadModels();
        console.log("Models loaded", detector.human, detector.nsfwModel);
    } catch (error) {
        console.log("Error loading models", error);
        chrome.runtime.sendMessage({ type: "reloadExtension" });
        return;
    }

    queue = new Queue(runDetection);
    startListening();
    startDebug(detector);
};

init();
