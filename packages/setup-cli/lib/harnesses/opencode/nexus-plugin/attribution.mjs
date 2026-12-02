export function isLegacyFireconnectUserAgent(name, value) {
  return name.toLowerCase() === "user-agent"
    && /^(?:fireconnect|nexus)\/(?:unknown|\d+\.\d+\.\d+)$/i.test(String(value).trim());
}

const ATTRIBUTION_REFERER = /^(?:nexus|fireconnect)\/(?:unknown|v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$/;

/** Nexus/FireConnect attribution distinguishes CLI-written providers from native ones. */
export function hasFireconnectAttributionHeader(headers) {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    return false;
  }
  return Object.entries(headers).some(([name, value]) => (
    name.toLowerCase() === "http-referer"
      && typeof value === "string"
      && ATTRIBUTION_REFERER.test(value.trim())
  ) || isLegacyFireconnectUserAgent(name, value));
}
