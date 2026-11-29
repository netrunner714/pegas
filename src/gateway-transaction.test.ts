import { describe, it, expect, beforeEach, mock } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let validateResult: { success: boolean; stdout: string; stderr: string } = { success: true, stdout: "", stderr: "" };
let reloadQueue: Array<{ success: boolean; stdout: string; stderr: string }> = [];
let reloadCalls = 0;

const actualDocker = await import("./docker.js");
mock.module("./docker.js", () => ({
  ...actualDocker,
  validateCaddyConfig: async () => validateResult,
  reloadCaddyConfig: async () => {
    const next = reloadQueue[Math.min(reloadCalls, reloadQueue.length - 1)] ?? { success: true, stdout: "", stderr: "" };
    reloadCalls += 1;
    return next;
  },
}));

const { applyGatewayFileTransaction } = await import("./gateway-transaction.js");

describe("issue #14: транзакции route-файла шлюза", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "pegas-txn-"));
    file = path.join(dir, "conf.d", "app-development.caddy");
    await fs.mkdir(path.dirname(file), { recursive: true });
    validateResult = { success: true, stdout: "", stderr: "" };
    reloadQueue = [];
    reloadCalls = 0;
  });

  it("успешная запись: новый файл на месте, validate и reload вызваны", async () => {
    await fs.writeFile(file, "old\n");
    const result = await applyGatewayFileTransaction({ gatewayDir: dir, filePath: file, nextContent: "new\n" });
    expect(result).toEqual({ success: true, restored: false });
    expect(await fs.readFile(file, "utf-8")).toBe("new\n");
    expect(reloadCalls).toBe(1);
  });

  it("ошибка validate откатывает файл к предыдущей версии", async () => {
    await fs.writeFile(file, "old\n");
    validateResult = { success: false, stdout: "", stderr: "invalid caddy" };
    const result = await applyGatewayFileTransaction({ gatewayDir: dir, filePath: file, nextContent: "broken\n" });
    expect(result.success).toBe(false);
    expect(result.stage).toBe("validate");
    expect(result.restored).toBe(true);
    expect(await fs.readFile(file, "utf-8")).toBe("old\n");
    expect(reloadCalls).toBe(0);
  });

  it("ошибка reload откатывает файл и повторно применяет старую конфигурацию", async () => {
    await fs.writeFile(file, "old\n");
    reloadQueue = [
      { success: false, stdout: "", stderr: "reload boom" },
      { success: true, stdout: "", stderr: "" },
    ];
    const result = await applyGatewayFileTransaction({ gatewayDir: dir, filePath: file, nextContent: "new\n" });
    expect(result.success).toBe(false);
    expect(result.stage).toBe("reload");
    expect(result.restored).toBe(true);
    expect(await fs.readFile(file, "utf-8")).toBe("old\n");
    // первый reload — новый конфиг, второй — восстановление рабочего
    expect(reloadCalls).toBe(2);
  });

  it("удаление файла при ошибке reload восстанавливает прежнее содержимое", async () => {
    await fs.writeFile(file, "old\n");
    reloadQueue = [{ success: false, stdout: "", stderr: "reload boom" }];
    const result = await applyGatewayFileTransaction({ gatewayDir: dir, filePath: file, nextContent: null });
    expect(result.success).toBe(false);
    expect(result.restored).toBe(true);
    expect(await fs.readFile(file, "utf-8")).toBe("old\n");
  });

  it("skipReload пишет файл без validate/reload", async () => {
    const result = await applyGatewayFileTransaction({
      gatewayDir: dir,
      filePath: file,
      nextContent: "new\n",
      skipReload: true,
    });
    expect(result.success).toBe(true);
    expect(reloadCalls).toBe(0);
    expect(await fs.readFile(file, "utf-8")).toBe("new\n");
  });
});