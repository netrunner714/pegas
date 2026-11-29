export interface EgressConfig {
  log: { loglevel: string };
  inbounds: Array<Record<string, unknown>>;
  outbounds: Array<Record<string, unknown>>;
}

function required(value: string | null, name: string): string {
  if (!value) throw new Error("egress: в VLESS-ссылке отсутствует " + name);
  return value;
}

/** Собирает Xray-конфиг HTTP-прокси с VLESS/Reality-выходом из vless:// ссылки. */
export function buildEgressConfig(vlessUrl: string, port: number): EgressConfig {
  let url: URL;
  try {
    url = new URL(vlessUrl.trim());
  } catch {
    throw new Error("egress: некорректная VLESS-ссылка");
  }
  if (url.protocol !== "vless:") throw new Error("egress: ссылка должна начинаться с vless://");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("egress: некорректный локальный порт");
  }

  const id = decodeURIComponent(url.username);
  const address = url.hostname;
  const remotePort = Number(url.port || "443");
  if (!id) throw new Error("egress: в VLESS-ссылке отсутствует UUID");
  if (!address) throw new Error("egress: в VLESS-ссылке отсутствует адрес");
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    throw new Error("egress: некорректный порт выходного узла");
  }

  const params = url.searchParams;
  const network = params.get("type") || "tcp";
  const security = params.get("security") || "none";
  const stream: Record<string, unknown> = { network, security };

  if (security === "reality") {
    stream.realitySettings = {
      serverName: required(params.get("sni"), "sni"),
      fingerprint: params.get("fp") || "chrome",
      publicKey: required(params.get("pbk"), "pbk"),
      shortId: params.get("sid") || "",
      spiderX: params.get("spx") || "",
    };
  } else if (security === "tls") {
    stream.tlsSettings = {
      serverName: params.get("sni") || address,
      fingerprint: params.get("fp") || "chrome",
    };
  }

  if (network === "xhttp") {
    stream.xhttpSettings = { path: params.get("path") || "/" };
  } else if (network === "ws") {
    const headers: Record<string, string> = {};
    if (params.get("host")) headers.Host = params.get("host") as string;
    stream.wsSettings = { path: params.get("path") || "/", headers };
  } else if (network === "grpc") {
    stream.grpcSettings = { serviceName: params.get("serviceName") || "" };
  } else if (network !== "tcp") {
    throw new Error("egress: неподдерживаемый транспорт " + network);
  }

  return {
    log: { loglevel: "warning" },
    inbounds: [
      {
        tag: "http-in",
        listen: "0.0.0.0",
        port,
        protocol: "http",
        settings: {},
        sniffing: { enabled: true, destOverride: ["http", "tls", "quic"] },
      },
    ],
    outbounds: [
      {
        tag: "proxy",
        protocol: "vless",
        settings: {
          vnext: [
            {
              address,
              port: remotePort,
              users: [{ id, encryption: "none", flow: params.get("flow") || "" }],
            },
          ],
        },
        streamSettings: stream,
      },
    ],
  };
}
