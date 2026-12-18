export function parseConnectionUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      return null;
    }
    return url;
  } catch {
    return null;
  }
}

export function buildManualPlexUrl(host: unknown, port: unknown, useSsl: unknown): URL | null {
  const hostname = typeof host === "string" ? host.trim() : "";
  if (!hostname || /[\s/\\?#@%]/.test(hostname) ||
      typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const authority = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return parseConnectionUrl(`${useSsl ? "https" : "http"}://${authority}:${port}`);
}
