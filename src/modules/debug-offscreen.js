// Debug-build-only: forwards telemetry to the debug server and reloads the extension when a
// newer build lands on disk. Release builds don't define HB_DEBUG, so this does nothing.
// HB_DEBUG = { server: "http://<mac-ip>:<port>", build: "<build id>" }, set by debug-config.js,
// which only the debug build's offscreen.html loads.
const POST_INTERVAL = 1000;
const BUILD_CHECK_INTERVAL = 2000;

export const startDebug = (detector) => {
    const config = globalThis.HB_DEBUG;
    if (!config?.server) return;
    const session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    let buffer = [];

    const push = (events) => {
        buffer.push(...events);
        // never let an unreachable server grow memory without bound
        if (buffer.length > 5000) buffer = buffer.slice(-5000);
    };

    chrome.runtime.onMessage.addListener((request) => {
        if (request.type === "hbDebug" && Array.isArray(request.events)) {
            push(request.events);
        }
    });

    push([
        {
            t: Date.now(),
            src: "offscreen",
            type: "hello",
            userAgent: navigator.userAgent,
            cores: navigator.hardwareConcurrency,
            memoryGb: navigator.deviceMemory,
            backend: detector.human?.tf?.getBackend?.(),
        },
    ]);

    const post = async () => {
        if (!buffer.length) return;
        const events = buffer;
        buffer = [];
        try {
            await fetch(`${config.server}/log`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ build: config.build, session, events }),
            });
        } catch (e) {
            // server down or unreachable: keep the events for the next attempt
            buffer = events.concat(buffer);
        }
    };
    setInterval(post, POST_INTERVAL);

    // the sync script replaces the unpacked folder; unpacked files are read from disk,
    // so the new build id shows up here before the extension itself is reloaded
    const checkBuild = async () => {
        try {
            const res = await fetch(
                chrome.runtime.getURL("src/debug-build.txt"),
                { cache: "no-store" }
            );
            if (!res.ok) return;
            const onDisk = (await res.text()).trim();
            if (onDisk && onDisk !== config.build) {
                await post();
                chrome.runtime.sendMessage({ type: "hbDebugReload" });
            }
        } catch (e) {
            // mid-swap: try again next time
        }
    };
    setInterval(checkBuild, BUILD_CHECK_INTERVAL);
};
