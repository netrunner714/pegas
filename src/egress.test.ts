import { describe, expect, it } from "bun:test";
import { buildEgressConfig } from "./egress.js";

const UUID = "11111111-1111-4111-8111-111111111111";
const URL_XHTTP = "vless://" + UUID + "@exit.example.com:443?type=xhttp&security=reality&sni=gate.example.com&fp=firefox&pbk=PUBLIC_KEY&sid=abcd&path=%2Fx&flow=";

describe("egress xray config", () => {
  it("builds http inbound and reality xhttp outbound", () => {
    const config = buildEgressConfig(URL_XHTTP, 10809);
    expect(config.inbounds[0]?.port).toBe(10809);
    expect(config.inbounds[0]?.protocol).toBe("http");
    const outbound = config.outbounds[0] as any;
    expect(outbound.protocol).toBe("vless");
    expect(outbound.settings.vnext[0].address).toBe("exit.example.com");
    expect(outbound.settings.vnext[0].port).toBe(443);
    expect(outbound.settings.vnext[0].users[0].id).toBe(UUID);
    expect(outbound.streamSettings.network).toBe("xhttp");
    expect(outbound.streamSettings.security).toBe("reality");
    expect(outbound.streamSettings.realitySettings.serverName).toBe("gate.example.com");
    expect(outbound.streamSettings.realitySettings.publicKey).toBe("PUBLIC_KEY");
    expect(outbound.streamSettings.xhttpSettings.path).toBe("/x");
  });

  it("supports tls, websocket and grpc transports", () => {
    const ws = buildEgressConfig(
      "vless://" + UUID + "@exit.example.com:443?type=ws&security=tls&sni=exit.example.com&path=%2Fws&host=cdn.example.com",
      10809,
    );
    const wsOut = ws.outbounds[0] as any;
    expect(wsOut.streamSettings.security).toBe("tls");
    expect(wsOut.streamSettings.wsSettings.path).toBe("/ws");
    expect(wsOut.streamSettings.wsSettings.headers.Host).toBe("cdn.example.com");

    const grpc = buildEgressConfig(
      "vless://" + UUID + "@exit.example.com:443?type=grpc&security=tls&serviceName=svc",
      10809,
    );
    expect((grpc.outbounds[0] as any).streamSettings.grpcSettings.serviceName).toBe("svc");

    const tcp = buildEgressConfig("vless://" + UUID + "@exit.example.com:443", 10809);
    expect((tcp.outbounds[0] as any).streamSettings.network).toBe("tcp");
    expect((tcp.outbounds[0] as any).streamSettings.security).toBe("none");
  });

  it("rejects invalid links and unsupported transport", () => {
    expect(() => buildEgressConfig("https://example.com", 10809)).toThrow("vless://");
    expect(() => buildEgressConfig("не ссылка", 10809)).toThrow("некорректная");
    expect(() => buildEgressConfig("vless://@exit.example.com:443", 10809)).toThrow("UUID");
    expect(() => buildEgressConfig("vless://" + UUID + "@exit.example.com:443", 0)).toThrow("локальный порт");
    expect(() =>
      buildEgressConfig(
        "vless://" + UUID + "@exit.example.com:443?type=kcp&security=tls",
        10809,
      ),
    ).toThrow("транспорт");
    expect(() =>
      buildEgressConfig(
        "vless://" + UUID + "@exit.example.com:443?security=reality&sni=s&pbk=",
        10809,
      ),
    ).toThrow("pbk");
  });
});
