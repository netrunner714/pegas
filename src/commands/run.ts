import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { findProjectRoot } from "../gateway.js";
import { CONTRACT_FILENAME, getProjectRuntimeId, validatePegasContract } from "../contract.js";
import { buildSdkContext } from "../runtime-compose.js";
import { parseEnvContent } from "../secrets.js";
import { prepareHostEnvironment } from "../host-environment.js";
import type { PegasContract } from "../types.js";

export interface RunOptions {
  cwd?: string;
  scenario?: string;
  service?: string;
  command: string[];
}

/** Запускает одну явно заданную команду без shell, с контекстом только её сервиса. */
export async function handleRun(options: RunOptions): Promise<number> {
  const root = await findProjectRoot(options.cwd ?? process.cwd());
  if (!root) throw new Error(`Не найден ${CONTRACT_FILENAME}.`);
  const contract = JSON.parse(await fs.readFile(path.join(root, CONTRACT_FILENAME), "utf8")) as PegasContract;
  const issues = validatePegasContract(contract);
  if (issues.length) throw new Error(`Некорректный контракт: ${issues.map((i) => `${i.path}: ${i.message}`).join(", ")}`);
  const scenario = options.scenario ?? "development";
  const serviceName = options.service;
  if (!serviceName || !options.command.length || !options.command[0]) throw new Error("Использование: pegas run <service> -s <scenario> -- <command> [args...]");
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(serviceName) || !Object.hasOwn(contract.services, serviceName)) throw new Error(`Неизвестный сервис: ${serviceName}.`);
  if (!contract.scenarios.includes(scenario)) throw new Error(`Неизвестный сценарий: ${scenario}.`);
  if (contract.services[serviceName].runtime?.[scenario]?.driver !== "bun") throw new Error(`Сервис ${serviceName} не является host-процессом в сценарии ${scenario}.`);
  const projectId = getProjectRuntimeId(root, contract.projectName);
  // Не запускаем с устаревшим или отсутствующим connect-контекстом.
  const contextPath = path.join(root, ".pegas", `context.${serviceName}.json`);
  const existing = await fs.readFile(contextPath, "utf8").catch(() => null);
  if (existing === null) throw new Error(`Контекст ${serviceName} отсутствует. Выполните pegas connect -s ${scenario}.`);
  const expected = buildSdkContext(contract, scenario, projectId, serviceName);
  if (existing !== expected) throw new Error(`Контекст ${serviceName} устарел. Повторите pegas connect -s ${scenario}.`);
  const rawEnv = await fs.readFile(path.join(root, ".env"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const env = prepareHostEnvironment(contract, scenario, serviceName, projectId, process.env, parseEnvContent(rawEnv));
  const child = spawn(options.command[0], options.command.slice(1), {
    cwd: root, env, stdio: "inherit", shell: false, detached: process.platform !== "win32",
  });
  let forceTimer: NodeJS.Timeout | undefined;
  let receivedSignal: NodeJS.Signals | undefined;
  const forward = (signal: NodeJS.Signals) => {
    if (!child.pid) return;
    try {
      if (process.platform !== "win32") process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  const onSignal = (signal: NodeJS.Signals) => {
    receivedSignal ??= signal;
    forward(signal);
    if (!forceTimer) forceTimer = setTimeout(() => forward("SIGKILL"), 5000);
  };
  const onInt = () => onSignal("SIGINT");
  const onTerm = () => onSignal("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        const effectiveSignal = receivedSignal ?? signal;
        resolve(effectiveSignal ? 128 + (os.constants.signals[effectiveSignal] ?? 0) : (code ?? 1));
      });
    });
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    if (forceTimer) clearTimeout(forceTimer);
  }
}
