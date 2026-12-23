import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

/**
 * fetch with a timeout and JSON handling, for calls to third-party APIs.
 * Throws HttpCallError on non-2xx responses with the response body attached.
 */
export class HttpCallError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: unknown
  ) {
    super(message);
    this.name = "HttpCallError";
  }
}

export interface HttpOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  json?: unknown;
  form?: Record<string, string>;
  timeoutMs?: number;
}

export const httpJson = async <T = unknown>(url: string, opts: HttpOptions = {}): Promise<T> => {
  const headers: Record<string, string> = { Accept: "application/json", ...opts.headers };
  let body: string | undefined;
  if (opts.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  } else if (opts.form) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(opts.form).toString();
  }
  const res = await fetch(url, {
    method: opts.method ?? (body ? "POST" : "GET"),
    headers,
    body,
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    /* keep text */
  }
  if (!res.ok)
    throw new HttpCallError(`${opts.method ?? "POST"} ${new URL(url).host} failed with ${res.status}`, res.status, parsed);
  return parsed as T;
};

/* ------------------------------- SSRF protection --------------------------- */

const privateRanges = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
] as const) {
  privateRanges.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["::ffff:0:0", 96],
] as const) {
  privateRanges.addSubnet(net, prefix, "ipv6");
}

/**
 * Rejects URLs that are not https or that resolve to private, loopback or
 * link-local addresses. Used before calling tenant-configured URLs (escalation
 * webhooks, call servers) so a tenant cannot make the platform probe its own
 * internal network. Disabled outside production to allow local testing.
 */
export const assertPublicUrl = async (raw: string): Promise<void> => {
  if (process.env.NODE_ENV !== "production") return;
  const url = new URL(raw);
  if (url.protocol !== "https:") throw new Error("Only https URLs are allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true });
  for (const { address, family } of addresses) {
    if (privateRanges.check(address, family === 6 ? "ipv6" : "ipv4")) {
      throw new Error(`URL resolves to a non-public address (${address})`);
    }
  }
};
