import manifest from "../package.json" with { type: "json" };

export const TARGET_AGENT_BROWSER_VERSION = "0.45.0";
export const MINIMUM_AGENT_BROWSER_VERSION = "0.45.0";
export const MINIMUM_PI_VERSION = manifest.devDependencies["@earendil-works/pi-coding-agent"];
