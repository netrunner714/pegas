import { describe, expect, it } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { handleRun } from "./run.js";
import { getProjectRuntimeId } from "../contract.js";
import { buildSdkContext } from "../runtime-compose.js";
import type { PegasContract } from "../types.js";

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-run-"));
  const contract: PegasContract = {
    projectName: "host-app", scenarios: ["development"], gateway: { development: { httpPort: 80, httpsPort: 443 } },
    services: {
      api: { runtime: { development: { driver: "bun" } }, port: { development: 3001 }, env: { MODE: { development: "api-mode" } }, secrets: ["API_SECRET"] },
      web: { runtime: { development: { driver: "bun" } }, port: { development: 3002 }, secrets: ["WEB_SECRET"] },
    },
  };
  await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(contract));
  await fs.writeFile(path.join(dir, "package.json"), "{}");
  await fs.writeFile(path.join(dir, ".env"), "API_SECRET=api-value\nWEB_SECRET=web-value\n");
  await fs.mkdir(path.join(dir, ".pegas"));
  for (const service of ["api", "web"]) {
    await fs.writeFile(path.join(dir, ".pegas", `context.${service}.json`), buildSdkContext(contract, "development", getProjectRuntimeId(dir, contract.projectName), service));
  }
  return dir;
}

describe("pegas run", () => {
  it("запускает команду без shell, с контекстом и секретом выбранного сервиса", async () => {
    const dir = await fixture();
    try {
      const output = path.join(dir, "out.json");
      const script = `require('node:fs').writeFileSync(process.argv[1],JSON.stringify({service:JSON.parse(process.env.PEGAS_CONTEXT).service,api:process.env.API_SECRET,web:process.env.WEB_SECRET,mode:process.env.MODE}))`;
      expect(await handleRun({ cwd: dir, service: "api", command: ["node", "-e", script, output] })).toBe(0);
      expect(JSON.parse(await fs.readFile(output, "utf8"))).toEqual({ service: "api", api: "api-value", mode: "api-mode" });
      expect(await handleRun({ cwd: dir, service: "web", command: ["node", "-e", script, output] })).toBe(0);
      expect(JSON.parse(await fs.readFile(output, "utf8"))).toEqual({ service: "web", web: "web-value" });
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it("возвращает код процесса и отказывает при устаревшем контексте", async () => {
    const dir = await fixture();
    try {
      expect(await handleRun({ cwd: dir, service: "api", command: ["node", "-e", "process.exit(7)"] })).toBe(7);
      await fs.writeFile(path.join(dir, ".pegas", "context.api.json"), "{}");
      await expect(handleRun({ cwd: dir, service: "api", command: ["node", "-v"] })).rejects.toThrow("устарел");
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it("CLI передаёт аргументы после -- без преобразования", async () => {
    const dir = await fixture();
    try {
      const output = path.join(dir, "argv.json");
      const script = "require('node:fs').writeFileSync(process.argv[1],JSON.stringify(process.argv.slice(2)))";
      const cli = path.resolve(import.meta.dirname, "../index.ts");
      const result = spawnSync("bun", ["run", cli, "run", "api", "-s", "development", "--", "node", "-e", script, output, "-scenario", "--flag"], { cwd: dir, encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(JSON.parse(await fs.readFile(output, "utf8"))).toEqual(["-scenario", "--flag"]);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it("Bun не подгружает чужие секреты из .env", async () => {
    const dir = await fixture();
    try {
      await fs.writeFile(path.join(dir, "check.ts"), "await Bun.write('out.json',JSON.stringify({api:process.env.API_SECRET,web:process.env.WEB_SECRET}))");
      expect(await handleRun({ cwd: dir, service: "api", command: ["bun", "run", "check.ts"] })).toBe(0);
      expect(JSON.parse(await fs.readFile(path.join(dir, "out.json"), "utf8"))).toEqual({ api: "api-value" });
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it.skipIf(process.platform === "win32")("передаёт SIGTERM группе потомков и возвращает код сигнала", async () => {
    const dir = await fixture();
    const cli = path.resolve(import.meta.dirname, "../index.ts");
    const childScript = `const fs=require('node:fs');fs.writeFileSync('ready-child','');process.on('SIGTERM',()=>{fs.writeFileSync('term-child','');process.exit(0)});setInterval(()=>{},1000)`;
    const parentScript = `const fs=require('node:fs');require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childScript)}],{stdio:'ignore'});fs.writeFileSync('ready-parent','');process.on('SIGTERM',()=>{fs.writeFileSync('term-parent','');process.exit(0)});setInterval(()=>{},1000)`;
    const runner = spawn("bun", ["run", cli, "run", "api", "--", "node", "-e", parentScript], { cwd: dir, stdio: "ignore" });
    try {
      let ready = false;
      for (let i = 0; i < 100; i++) {
        const [p, c] = await Promise.all(["ready-parent", "ready-child"].map((name) => fs.access(path.join(dir, name)).then(() => true, () => false)));
        if (p && c) { ready = true; break; }
        await Bun.sleep(50);
      }
      expect(ready).toBe(true);
      const exited = new Promise<number | null>((resolve) => runner.once("close", resolve));
      runner.kill("SIGTERM");
      expect(await Promise.race([exited, Bun.sleep(5000).then(() => null)])).toBe(143);
      expect(await fs.readFile(path.join(dir, "term-parent"), "utf8")).toBe("");
      expect(await fs.readFile(path.join(dir, "term-child"), "utf8")).toBe("");
    } finally { runner.kill("SIGKILL"); await fs.rm(dir, { recursive: true, force: true }); }
  }, 10000);
  it("останавливает группу при ошибке одного сервиса", async () => {
    const dir = await fixture();
    try {
      const contract = JSON.parse(await fs.readFile(path.join(dir, "pegas.json"), "utf8"));
      contract.services.api.hostCommand = { development: ["node", "-e", "setTimeout(()=>process.exit(7),500)"] };
      contract.services.web.hostCommand = { development: ["node", "-e", "require('node:fs').writeFileSync('ready-web','');process.on('SIGTERM',()=>{require('node:fs').writeFileSync('term-web','');process.exit(0)});setInterval(()=>{},1000)"] };
      await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(contract));
      expect(await handleRun({ cwd: dir, services: ["api", "web"], command: [] })).toBe(7);
      expect(await fs.readFile(path.join(dir, "ready-web"), "utf8")).toBe("");
      expect(await fs.readFile(path.join(dir, "term-web"), "utf8")).toBe("");
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it("не запускает ни один процесс, если конфигурация группы неполна", async () => {
    const dir = await fixture();
    try {
      const contract = JSON.parse(await fs.readFile(path.join(dir, "pegas.json"), "utf8"));
      contract.services.api.hostCommand = { development: ["node", "-e", "require('node:fs').writeFileSync('started','')"] };
      await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(contract));
      await expect(handleRun({ cwd: dir, services: ["api", "web"], command: [] })).rejects.toThrow("hostCommand");
      expect(await fs.access(path.join(dir, "started")).then(() => true, () => false)).toBe(false);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  it("отклоняет рабочую папку за пределами проекта через симлинк", async () => {
    const dir = await fixture();
    try {
      const contract = JSON.parse(await fs.readFile(path.join(dir, "pegas.json"), "utf8"));
      contract.services.api.hostCwd = { development: "outside" };
      await fs.symlink(os.tmpdir(), path.join(dir, "outside"));
      await fs.writeFile(path.join(dir, "pegas.json"), JSON.stringify(contract));
      await expect(handleRun({ cwd: dir, service: "api", command: ["node", "-v"] })).rejects.toThrow("вне проекта");
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
});
