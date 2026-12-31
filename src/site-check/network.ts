import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import ipaddr from "ipaddr.js";
import { version } from "../version.js";

export const scannerAgent = "ezStatsSiteCheck";
const userAgent = scannerAgent + "/" + version + " (+https://ezstats.io/mcp/)";

export interface Resource {
  url: string;
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  error?: string;
}

export type ReadResource = (url: URL, accept: string, deadline: number) => Promise<Resource>;

export function publicAddress(address: string): boolean {
  if (!ipaddr.isValid(address)) return false;
  const ip = ipaddr.parse(address);
  if (ip.range() !== "unicast") return false;
  return ip.kind() === "ipv4" || (ip.toByteArray()[0] & 0xe0) === 0x20;
}

export function publicUrl(input: string): URL {
  if (!/^https?:\/\//i.test(input) || input.length > 4096 || /[\s\\\x00-\x1f\x7f]/u.test(input)) throw new Error("Expected a public HTTP or HTTPS URL.");
  const url = new URL(input);
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port ||
      !host || (isIP(host) ? !publicAddress(host) : !host.includes(".") || /(?:^|\.)(?:localhost|local|internal|test|invalid|onion)$/.test(host))) {
    throw new Error("Use a public HTTP or HTTPS URL on its standard port, without credentials.");
  }
  return url;
}

export function sameWebsite(first: URL, next: URL): boolean {
  const host = (url: URL) => url.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  return host(first) === host(next) && !(first.protocol === "https:" && next.protocol !== "https:");
}

/** Connect to the validated address directly. Host and TLS identity still refer to the public URL. */
export const readPublic: ReadResource = async (url, accept, deadline) => {
  publicUrl(url.href);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const remaining = () => Math.max(1, Math.min(7000, deadline - Date.now()));
  let dnsTimer: NodeJS.Timeout | undefined;
  const addresses = await Promise.race([
    lookup(host, { all: true, verbatim: true }),
    new Promise<never>((_, reject) => { dnsTimer = setTimeout(() => reject(new Error("DNS lookup timed out.")), remaining()); }),
  ]).finally(() => clearTimeout(dnsTimer));
  if (!addresses.length || addresses.some(row => !publicAddress(row.address))) throw new Error("The host did not resolve exclusively to public addresses.");
  const address = addresses.find(row => row.family === 4) ?? addresses[0];
  const secure = url.protocol === "https:";
  return new Promise<Resource>((resolve, reject) => {
    const request = (secure ? https : http).request({
      hostname: address.address, family: address.family, port: secure ? 443 : 80, agent: false,
      ...(secure && !isIP(host) ? { servername: host } : {}),
      path: url.pathname + url.search, method: "GET",
      headers: { Host: url.host, "User-Agent": userAgent, Accept: accept, "Accept-Encoding": "identity" },
    }, response => {
      const result: Resource = { url: url.href, status: response.statusCode ?? 0, headers: response.headers, body: "" };
      const directives = response.headersDistinct["x-robots-tag"];
      if (directives) result.headers["x-robots-tag"] = directives;
      if (result.status < 200 || result.status >= 300) {
        resolve(result);
        response.destroy();
        return;
      }
      const encoding = response.headers["content-encoding"];
      if (encoding && encoding.toLowerCase() !== "identity") {
        resolve({ ...result, error: "The response used an unsupported content encoding." });
        response.destroy();
        return;
      }
      let bytes = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) request.destroy(new Error("The response exceeded the 1 MiB check limit."));
        else chunks.push(chunk);
      });
      response.on("end", () => resolve({ ...result, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    const timer = setTimeout(() => request.destroy(new Error("The public request timed out.")), remaining());
    request.on("close", () => clearTimeout(timer));
    request.on("error", reject);
    request.end();
  });
};
