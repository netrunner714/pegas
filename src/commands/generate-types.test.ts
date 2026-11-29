import { describe, it, expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import child_process from "node:child_process";
import { buildTypesModule, handleGenerateTypes } from "./generate-types.js";
import type { PegasContract } from "../types.js";

function fixture(): PegasContract {
  return {
    projectName: "typed-app",
    scenarios: ["development", "production"],
    gateway: {
      development: { httpPort: 80, httpsPort: 443 },
      production: { httpPort: 80, httpsPort: 443, acmeEmail: "ops@example.com" },
    },
    services: {
      api: {
        runtime: { development: { driver: "docker" }, production: { driver: "docker" } },
        image: { development: "node:24", production: "node:24" },
        port: { development: 3000, production: 3000 },
        domains: { development: ["api.typed.localhost"], production: ["api.example.com"] },
      },
      worker: {
        runtime: { development: { driver: "bun" }, production: { driver: "bun" } },
        port: { development: 4000, production: 4000 },
      },
      redis: {
        runtime: { development: { driver: "docker" }, production: { driver: "docker" } },
        image: { development: "redis:7", production: "redis:7" },
        port: { development: 6379, production: 6379 },
      },
    },
  } as unknown as PegasContract;
}

describe("issue #21: typed Runtime SDK generation", () => {
  it("генерирует точные ключи и поля без index signature", () => {
    const { content, services } = buildTypesModule(fixture(), "production");
    expect(services).toEqual(["api", "redis", "worker"]);
    expect(content).toContain('"api": {');
    expect(content).toContain('driver: "docker";');
    expect(content).toContain("port: 3000;");
    expect(content).toContain('domains: readonly ["api.example.com"];');
    expect(content).toContain('"worker": {');
    expect(content).toContain('driver: "bun";');
    // host-сервис не получает внутренний адрес
    expect(content).not.toMatch(/"worker": \{[^}]*internalUrl/s);
    // никаких произвольных строковых ключей
    expect(content).not.toContain("[key: string]");
    expect(content).not.toContain("Record<string");
  });

  it("детерминирован: повторная генерация идентична", () => {
    expect(buildTypesModule(fixture(), "production").content).toBe(buildTypesModule(fixture(), "production").content);
  });

  it("сценарий влияет на домены в типах", () => {
    expect(buildTypesModule(fixture(), "development").content).toContain('domains: readonly ["api.typed.localhost"];');
  });

  it("handleGenerateTypes пишет файл; неизвестный сценарий — ошибка", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pegas-types-"));
    try {
      fs.writeFileSync(path.join(dir, "pegas.json"), JSON.stringify(fixture()));
      await handleGenerateTypes({ cwd: dir, scenario: "production", out: "src/pegas.runtime.generated.ts", noExit: true });
      const out = path.join(dir, "src", "pegas.runtime.generated.ts");
      expect(fs.existsSync(out)).toBe(true);
      expect(fs.readFileSync(out, "utf-8")).toContain("PegasServices");

      const errors: string[] = [];
      const orig = console.error;
      console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
      try {
        await handleGenerateTypes({ cwd: dir, scenario: "staging", noExit: true });
      } finally {
        console.error = orig;
      }
      expect(errors.join("\n")).toContain('Сценарий "staging" не объявлен');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const tscPath = path.resolve(import.meta.dir, "..", "..", "node_modules", ".bin", "tsc");
const canTypecheck = fs.existsSync(tscPath);

describe.skipIf(!canTypecheck)("issue #21: compile-time проверка сгенерированных типов", () => {
  it("существующий сервис типизирован, опечатка не компилируется", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pegas-types-tsc-"));
    try {
      fs.writeFileSync(path.join(dir, "generated.ts"), buildTypesModule(fixture(), "production").content);
      const pkgDir = path.join(dir, "node_modules", "@netrunner714", "pegas");
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: "@netrunner714/pegas",
          version: "0.0.0",
          type: "module",
          exports: { "./runtime": { types: "./runtime.d.ts", default: "./runtime.js" } },
        })
      );
      fs.writeFileSync(path.join(pkgDir, "runtime.js"), "export {};\n");
      fs.writeFileSync(
        path.join(pkgDir, "runtime.d.ts"),
        [
          "export interface SdkServiceInfo { driver: string; scheme: string; port?: number; alias?: string; internalUrl?: string; domains?: string[]; url?: string }",
          "export function services(): Record<string, SdkServiceInfo>;",
          "export function currentService(): { name: string; scenario: string; port?: number; domains: string[]; url?: string; rootDomain: string };",
          "export function secret(name: string): string;",
          "export function config(name: string): string;",
          "export function optionalConfig(name: string): string | undefined;",
        ].join("\n")
      );
      fs.writeFileSync(
        path.join(dir, "positive.ts"),
        'import { services, currentService } from "./generated";\nconst port: number = services().api.port;\nconst name = currentService().name;\nconsole.log(port, name);\n'
      );
      fs.writeFileSync(
        path.join(dir, "negative.ts"),
        'import { services } from "./generated";\nservices().postgress;\n'
      );

      const run = (file: string) =>
        child_process.spawnSync(
          tscPath,
          ["--noEmit", "--strict", "--skipLibCheck", "--target", "es2022", "--module", "esnext", "--moduleResolution", "bundler", file],
          { cwd: dir, encoding: "utf-8", timeout: 120_000 }
        );

      const positive = run("positive.ts");
      expect(positive.status).toBe(0);

      const negative = run("negative.ts");
      expect(negative.status).not.toBe(0);
      expect(String(negative.stdout) + String(negative.stderr)).toContain("postgress");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
