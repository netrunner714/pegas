import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";

export function gatewayRuntimeSettings() {
  const file = path.join(process.env.PEGAS_HOME || path.join(os.homedir(), ".pegas"), "gateway.json");
  let raw: string | undefined;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const profile = raw === undefined ? {} : JSON.parse(raw);
  const allowed = ["httpBind", "httpsBind", "httpPort", "httpsPort", "publishUdp", "acmeEmail"];
  if (!profile || typeof profile !== "object" || Array.isArray(profile) || Object.keys(profile).some(k => !allowed.includes(k))) {
    throw new Error(`Invalid gateway profile in ${file}. Supported keys: ${allowed.join(", ")}`);
  }
  function port(key: string, env: string, fallback: number): number {
    const value = key in profile ? profile[key] : Number(process.env[env] || fallback);
    if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${key} (${env}) must be an integer from 1 to 65535`);
    return value;
  }
  function bind(key: string): string {
    if (!(key in profile)) return "";
    if (typeof profile[key] !== "string" || !isIP(profile[key]) || profile[key].includes("%")) throw new Error(`${key} must be an IP address`);
    return isIP(profile[key]) === 6 ? new URL(`http://[${profile[key]}]`).hostname.slice(1, -1) : profile[key];
  }
  const publishUdp = "publishUdp" in profile ? profile.publishUdp : true;
  if (typeof publishUdp !== "boolean") throw new Error("publishUdp must be boolean");
  const acmeEmail = "acmeEmail" in profile ? profile.acmeEmail : (process.env.PEGAS_ACME_EMAIL || "admin@netrunner714.ru").trim();
  if (typeof acmeEmail !== "string" || !/^[A-Za-z0-9._+%-]+@[A-Za-z0-9.-]+$/.test(acmeEmail)) throw new Error("Invalid gateway acmeEmail");
  return {
    profile: raw === undefined ? null : file,
    httpBind: bind("httpBind"), httpsBind: bind("httpsBind"),
    httpPort: port("httpPort", "PEGAS_GATEWAY_HTTP_PORT", 80),
    httpsPort: port("httpsPort", "PEGAS_GATEWAY_HTTPS_PORT", 443),
    publishUdp, acmeEmail,
  };
}

export function gatewayPorts(settings: ReturnType<typeof gatewayRuntimeSettings>): string[] {
  function prefix(ip: string) {
    if (!ip) return "";
    return isIP(ip) === 6 ? `[${ip}]:` : `${ip}:`;
  }
  const https = `${prefix(settings.httpsBind)}${settings.httpsPort}:443`;
  return [`${prefix(settings.httpBind)}${settings.httpPort}:80`, https, ...(settings.publishUdp ? [https + "/udp"] : [])];
}
