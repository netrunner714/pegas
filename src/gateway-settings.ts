import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/** A single operator-owned file for all projects on this machine. */
export function gatewayRuntimeSettings() {
  const override = process.env.PEGAS_GATEWAY_CONFIG;
  if (override && !isAbsolute(override)) throw new Error("PEGAS_GATEWAY_CONFIG requires an absolute path");
  const location = override || join(process.env.PEGAS_HOME || join(homedir(), ".pegas"), "gateway.json");
  let file: string | undefined;
  let config: Record<string, unknown> = {};
  let raw: string | undefined;
  try {
    raw = readFileSync(location, "utf8");
  } catch (error) {
    if (override || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (raw !== undefined) {
    file = location;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Invalid gateway JSON in ${file}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a gateway configuration object");
    config = parsed;
    const keys = ["httpPort", "httpsPort", "httpBind", "httpsBind", "publishUdp", "acmeEmail"];
    for (const key of Object.keys(config)) {
      if (!keys.includes(key)) throw new Error(`Unknown gateway configuration field: ${key}`);
    }
  }
  function port(key: string, env: string, fallback: number) {
    const value = key in config ? config[key] : Number(process.env[env] || fallback);
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
      throw new Error(`${key} (${env}) must be an integer from 1 to 65535`);
    }
    return value;
  }
  function bind(key: string) {
    if (!(key in config)) return "";
    const ip = config[key];
    if (typeof ip !== "string" || !isIP(ip) || ip.includes("%")) throw new Error(`${key} requires an IP address`);
    return isIP(ip) === 6 ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip;
  }
  const publishUdp = "publishUdp" in config ? config.publishUdp : true;
  if (typeof publishUdp !== "boolean") throw new Error("publishUdp requires a boolean");
  const acmeEmail = "acmeEmail" in config ? config.acmeEmail : (process.env.PEGAS_ACME_EMAIL || "admin@netrunner714.ru").trim();
  if (typeof acmeEmail !== "string" || !/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]+$/.test(acmeEmail)) throw new Error("Invalid gateway ACME email");
  return {
    file,
    httpPort: port("httpPort", "PEGAS_GATEWAY_HTTP_PORT", 80),
    httpsPort: port("httpsPort", "PEGAS_GATEWAY_HTTPS_PORT", 443),
    httpBind: bind("httpBind"),
    httpsBind: bind("httpsBind"),
    publishUdp,
    acmeEmail,
  };
}

export function gatewayPorts(settings: ReturnType<typeof gatewayRuntimeSettings>) {
  function prefix(ip: string) {
    if (!ip) return "";
    return isIP(ip) === 6 ? `[${ip}]:` : ip + ":";
  }
  const https = prefix(settings.httpsBind) + settings.httpsPort + ":443";
  return [prefix(settings.httpBind) + settings.httpPort + ":80", https, ...(settings.publishUdp ? [https + "/udp"] : [])];
}
