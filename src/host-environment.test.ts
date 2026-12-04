import { describe, expect, it } from "bun:test";
import { prepareHostEnvironment } from "./host-environment.js";
import type { PegasContract } from "./types.js";

const contract: PegasContract = {
  projectName: "host-app", scenarios: ["development"], gateway: { development: { httpPort: 80, httpsPort: 443 } },
  services: {
    api: { runtime: { development: { driver: "bun" } }, port: { development: 3001 }, env: { MODE: { development: "configured" } }, secrets: ["API_SECRET"] },
    web: { runtime: { development: { driver: "bun" } }, port: { development: 3002 }, secrets: ["WEB_SECRET"] },
    db: { runtime: { development: { driver: "docker" } }, image: { development: "postgres:18" }, port: { development: 5432 } },
  },
};

describe("окружение host-сервиса", () => {
  it("передаёт только объявленные секреты и собственный контекст", () => {
    const env = prepareHostEnvironment(contract, "development", "api", "abc", { PATH: "/bin", API_SECRET: "inherited", WEB_SECRET: "foreign", PEGAS_SERVICE: "web" }, new Map([["API_SECRET", "file-value"], ["WEB_SECRET", "hidden"]]));
    expect(env.API_SECRET).toBe("file-value");
    expect(env.WEB_SECRET).toBeUndefined();
    expect(env.PEGAS_SERVICE).toBeUndefined();
    expect(env.PATH).toBe("/bin");
    expect(env.MODE).toBe("configured");
    const context = JSON.parse(env.PEGAS_CONTEXT!);
    expect(context.service).toBe("api");
    expect(env.PEGAS_CONTEXT).not.toContain("file-value");
  });

  it("отклоняет отсутствие секрета, docker-сервис и host-недоступный discovery", () => {
    expect(() => prepareHostEnvironment(contract, "development", "api", "abc", {}, new Map())).toThrow("API_SECRET");
    expect(() => prepareHostEnvironment(contract, "development", "db", "abc", {}, new Map())).toThrow("host-процессом");
    const broken = structuredClone(contract);
    broken.services.api.env = { DATABASE_URL: { development: "pegas://db" } };
    expect(() => prepareHostEnvironment(broken, "development", "api", "abc", {}, new Map())).toThrow("недоступен host-процессу");
  });
});
