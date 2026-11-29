import { describe, expect, it } from "bun:test";
import os from "node:os";
import { createRuntimeCompose } from "./runtime-compose.js";
import type { PegasContract } from "./types.js";

const UUID = "11111111-1111-4111-8111-111111111111";
const VLESS = "vless://" + UUID + "@exit.example.com:443?type=xhttp&security=reality&sni=gate.example.com&pbk=KEY&sid=abcd&path=%2F";

function contract(): PegasContract {
  return {
    projectName: "egress-app",
    scenarios: ["production"],
    gateway: { production: { httpPort: 80, httpsPort: 443, acmeEmail: "a@b.co" } },
    services: {
      egress: {
        runtime: { production: { driver: "docker" } },
        image: { production: "ghcr.io/xtls/xray-core:26.11.9" },
        port: { production: 10809 },
        secrets: ["EGRESS_VLESS_URL"],
        egress: { secret: "EGRESS_VLESS_URL" },
      },
      api: {
        runtime: { production: { driver: "docker" } },
        image: { production: "node:26" },
        port: { production: 3000 },
        env: { EGRESS_PROXY_URL: { production: "pegas://egress" } },
      },
    },
  };
}

describe("runtime-compose: egress service", () => {
  it("generates xray config, default healthcheck and http discovery", () => {
    const { manifest } = createRuntimeCompose(contract(), {
      projectRoot: os.tmpdir(),
      projectId: "myapp",
      environment: "production",
      secretValues: { EGRESS_VLESS_URL: VLESS },
    });
    const services = manifest.services as any;
    const egress = services.egress;
    expect(egress.configs).toEqual([
      { source: "egress-egress", target: "/usr/local/etc/xray/config.json", mode: 0o444 },
    ]);
    expect(egress.healthcheck.test).toEqual(["CMD", "/usr/local/bin/xray", "version"]);
    expect(services.api.environment.EGRESS_PROXY_URL).toBe("http://myapp-production-egress:10809");
    const configs = manifest.configs as any;
    const parsed = JSON.parse(configs["egress-egress"].content);
    expect(parsed.inbounds[0].port).toBe(10809);
    expect(parsed.outbounds[0].settings.vnext[0].address).toBe("exit.example.com");
  });

  it("fails when the egress secret is missing", () => {
    expect(() =>
      createRuntimeCompose(contract(), {
        projectRoot: os.tmpdir(),
        projectId: "myapp",
        environment: "production",
      }),
    ).toThrow("EGRESS_VLESS_URL");
  });
});
