import { spawn, type ChildProcess } from "node:child_process";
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
  services?: string[];
  command: string[];
}
interface PreparedService { name: string; cwd: string; env: NodeJS.ProcessEnv; command: string[] }

/** Подготавливает все процессы до запуска, затем управляет их общей остановкой. */
export async function handleRun(options: RunOptions): Promise<number> {
  const root = await findProjectRoot(options.cwd ?? process.cwd());
  if (!root) throw new Error(`Не найден ${CONTRACT_FILENAME}.`);
  const contract = JSON.parse(await fs.readFile(path.join(root, CONTRACT_FILENAME), "utf8")) as PegasContract;
  const issues = validatePegasContract(contract);
  if (issues.length) throw new Error(`Некорректный контракт: ${issues.map((i) => `${i.path}: ${i.message}`).join(", ")}`);
  const scenario = options.scenario ?? "development";
  if (!contract.scenarios.includes(scenario)) throw new Error(`Неизвестный сценарий: ${scenario}.`);
  const requested = options.services?.length ? options.services : (options.service ? [options.service] : []);
  const names = requested.length ? requested : Object.entries(contract.services)
    .filter(([, service]) => service.runtime?.[scenario]?.driver === "bun" && service.hostCommand?.[scenario]?.length)
    .map(([name]) => name);
  if (!names.length || new Set(names).size !== names.length) throw new Error("Укажите неповторяющиеся имена host-сервисов.");
  if (options.command.length && names.length !== 1) throw new Error("Команда после -- допустима только для одного сервиса.");
  const projectId = getProjectRuntimeId(root, contract.projectName);
  const realRoot = await fs.realpath(root);
  const rawEnv = await fs.readFile(path.join(root, ".env"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const secrets = parseEnvContent(rawEnv);
  const prepared: PreparedService[] = [];
  for (const serviceName of names) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(serviceName) || !Object.hasOwn(contract.services, serviceName)) throw new Error(`Неизвестный сервис: ${serviceName}.`);
    const service = contract.services[serviceName];
    if (service.runtime?.[scenario]?.driver !== "bun") throw new Error(`Сервис ${serviceName} не является host-процессом в сценарии ${scenario}.`);
    const command = options.command.length ? options.command : service.hostCommand?.[scenario];
    if (!command?.length || !command[0]) throw new Error(`Для ${serviceName} не задана hostCommand; передайте команду после --.`);
    const cwd = await fs.realpath(path.resolve(root, service.hostCwd?.[scenario] ?? "."));
    const relative = path.relative(realRoot, cwd);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`Рабочая папка ${serviceName} находится вне проекта.`);
    const contextPath = path.join(root, ".pegas", `context.${serviceName}.json`);
    const existing = await fs.readFile(contextPath, "utf8").catch(() => null);
    if (existing === null) throw new Error(`Контекст ${serviceName} отсутствует. Выполните pegas connect -s ${scenario}.`);
    if (existing !== buildSdkContext(contract, scenario, projectId, serviceName)) throw new Error(`Контекст ${serviceName} устарел. Повторите pegas connect -s ${scenario}.`);
    prepared.push({ name: serviceName, cwd, command, env: prepareHostEnvironment(contract, scenario, serviceName, projectId, process.env, secrets) });
  }
  return supervise(prepared);
}

async function supervise(services: PreparedService[]): Promise<number> {
  const children = new Set<ChildProcess>();
  const groups = new Set<number>();
  let forceTimer: NodeJS.Timeout | undefined;
  let receivedSignal: NodeJS.Signals | undefined;
  let stopping = false;
  let result = 0;
  const forward = (signal: NodeJS.Signals) => {
    if (process.platform !== "win32") {
      for (const pid of groups) {
        try { process.kill(-pid, signal); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      return;
    }
    for (const child of children) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
      try {
        child.kill(signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  };
  const stop = (signal: NodeJS.Signals) => {
    if (!stopping) { stopping = true; forward(signal); }
    if (!forceTimer) forceTimer = setTimeout(() => forward("SIGKILL"), 5000);
  };
  const onSignal = (signal: NodeJS.Signals) => { receivedSignal ??= signal; stop(signal); };
  const onInt = () => onSignal("SIGINT");
  const onTerm = () => onSignal("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  try {
    const done = services.map(({ name, command, cwd, env }) => new Promise<void>((resolve) => {
      const child = spawn(command[0], command.slice(1), { cwd, env, stdio: "inherit", shell: false, detached: process.platform !== "win32" });
      children.add(child);
      if (child.pid && process.platform !== "win32") groups.add(child.pid);
      let failedToStart = false;
      child.once("error", (error) => {
        failedToStart = true;
        if (!stopping) { result = 1; console.error(`Не удалось запустить ${name}: ${error.message}`); stop("SIGTERM"); }
      });
      child.once("close", (code, signal) => {
        children.delete(child);
        if (!stopping && !failedToStart) {
          result = signal ? 128 + (os.constants.signals[signal] ?? 0) : (code ?? 1);
          if (services.length > 1) {
            // Сервисы группы считаются долгоживущими: даже успешный выход
            // одного останавливает остальных, чтобы не оставить частичную среду.
            if (result === 0) result = 1;
            console.error(`Сервис ${name} завершился; остальные процессы останавливаются.`);
            stop("SIGTERM");
          } else {
            // Дочерние процессы могут пережить завершившийся executable.
            stop("SIGTERM");
          }
        }
        resolve();
      });
    }));
    await Promise.all(done);
    if (stopping && process.platform !== "win32") {
      const deadline = Date.now() + 5000;
      const groupsAlive = () => [...groups].some((pid) => {
        try { process.kill(-pid, 0); return true; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return false; throw error; }
      });
      while (groupsAlive() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      if (groupsAlive()) forward("SIGKILL");
    }
    return receivedSignal ? 128 + (os.constants.signals[receivedSignal] ?? 0) : result;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
    if (forceTimer) clearTimeout(forceTimer);
  }
}
