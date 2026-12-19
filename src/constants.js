export const DEFAULT_SETTINGS = {
    status: true,
    blurryStartMode: false,
    blurAmount: 20,
    blurImages: true,
    blurVideos: true,
    blurMale: false,
    blurFemale: true,
    // off by default in the family fork: gender blur is the focus, and the nsfw model
    // doubles detection time and misfires on ordinary scenes
    blurNsfw: false,
    unblurImages: false,
    unblurVideos: false,
    gray: true,
    strictness: 0.5, // goes from 0 to 1
};

export const STATUSES = {
    // the numbers are there to make it easier to sort
    ERROR: "-1ERROR",
    OBSERVED: "0OBSERVED",
    QUEUED: "1QUEUED",
    LOADING: "2LOADING",
    LOADED: "3LOADED",
    PROCESSING: "4PROCESSING",
    PROCESSED: "5PROCESSED",
    DISABLED: "9DISABLED",
};
