// HB_DEBUG=1 builds the debug content script (see debug/build.mjs); release builds leave it off
const debug = process.env.HB_DEBUG === "1";

export default {
    define: {
        __HB_DEBUG__: JSON.stringify(debug),
    },
    build: {
        rollupOptions: {
            input: "src/content.js",
            output: {
                format: "iife",
                name: "content",
                dir: process.env.HB_OUT_DIR || "dist",
                entryFileNames: "[name].js",
            },
        },
    },
};
