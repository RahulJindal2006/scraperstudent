/** Display names for the browser, where the adapters themselves are not loaded. */
export const PROVIDER_NAMES: Record<string, string> = {
  apollo: "Apollo",
  hunter: "Hunter",
  clay: "Clay",
  prospeo: "Prospeo",
  signalhire: "SignalHire",
  pdl: "People Data Labs",
  outscraper: "Outscraper",
  zoominfo: "ZoomInfo",
  anthropic: "Claude",
};

/** Source names as the adapters label them, for lists of results and credits. */
export const SOURCE_LABELS: Record<string, string> = {
  apollo: "Apollo.io",
  hunter: "Hunter.io",
  clay: "Clay",
  prospeo: "Prospeo",
  signalhire: "SignalHire",
  pdl: "People Data Labs",
  outscraper: "Outscraper",
  zoominfo: "ZoomInfo",
};

/** The message the "connected" tab sends to the Connect page so it updates at once. */
export const CONNECT_CHANNEL = "scraperstudent-connect";
