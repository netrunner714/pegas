import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import type { SystemdOptions } from "./types.js";

export interface SystemdPlan {
  executable: string;
  cwd: string;
  args: string[];
  user: string;
  restart: SystemdOptions["restart"];
  stopTimeoutSec: number;
  preStart?: string[];
  after?: string[];
}

/** Read-only preparation: verifies executable artifacts before any unit is stopped. */
export async function prepareSystemdPlan(projectRoot: string, options: SystemdOptions): Promise<SystemdPlan> {
  const executable = path.resolve(projectRoot, options.executable);
  const cwd = path.resolve(projectRoot, options.cwd ?? ".");
  if (!/^[A-Za-z_][A-Za-z0-9_-]*\$?$/.test(options.user)) throw new Error("Invalid systemd user");
  if (/[\s%\\]/.test(cwd)) throw new Error("Invalid systemd working directory");
  for (const value of [...(options.args ?? []), ...(options.preStart ?? [])]) quoteSystemd(value);
  const cwdStat = await stat(cwd);
  if (!cwdStat.isDirectory()) throw new Error("systemd working directory is not a directory");
  const verifyExecutable = async (file: string) => {
    const info = await stat(file);
    if (!info.isFile()) throw new Error("systemd executable is not a regular file");
    await access(file, constants.X_OK);
  };
  await verifyExecutable(executable);
  const preStart = options.preStart?.length
    ? [path.resolve(projectRoot, options.preStart[0]), ...options.preStart.slice(1)]
    : undefined;
  if (preStart) await verifyExecutable(preStart[0]);
  return { executable, cwd, args: [...(options.args ?? [])], user: options.user, restart: options.restart, stopTimeoutSec: options.stopTimeoutSec, preStart };
}

import { mkdir, readFile, rename, rm, writeFile, chmod } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";

interface SystemdPaths { stateRoot: string; unitRoot: string; systemctl: string }
const defaultPaths: SystemdPaths = { stateRoot: "/var/lib/pegas", unitRoot: "/etc/systemd/system", systemctl: "systemctl" };

function checkUnit(unit: string): void {
  if (!/^pegas-[A-Za-z0-9_-]+-[a-f0-9]{16}\.service$/.test(unit)) throw new Error("Invalid Pegas unit name");
}
function quoteSystemd(value: string): string {
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error("Control characters are not supported in systemd values");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$")}"`;
}
function command(paths: SystemdPaths, ...args: string[]): void {
  const result = spawnSync(paths.systemctl, args, { stdio: "ignore" });
  if (result.status !== 0) throw new Error(`systemctl ${args[0]} failed`);
}
/** Start-limit счётчик переживает неудачный запуск: без сброса повторный start запрещён. */
function resetFailed(paths: SystemdPaths, unit: string): void {
  spawnSync(paths.systemctl, ["reset-failed", unit], { stdio: "ignore" });
}
async function maybeRead(file: string): Promise<Buffer | undefined> {
  try { return await readFile(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
async function atomicWrite(file: string, data: string | Buffer, mode: number): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, data, { mode, flag: "wx" }); await rename(temporary, file); }
  finally { await rm(temporary, { force: true }); }
}

export async function installSystemdUnit(unit: string, plan: SystemdPlan, env: Record<string, string>, ready: () => Promise<void>, paths: SystemdPaths = defaultPaths): Promise<void> {
  checkUnit(unit);
  const state = path.join(paths.stateRoot, unit);
  const unitPath = path.join(paths.unitRoot, unit);
  const envPath = path.join(state, "environment");
  const binary = await readFile(plan.executable);
  const digest = createHash("sha256").update(binary).digest("hex");
  const binaryPath = path.join(state, `artifact-${digest}`);
  const envText = Object.entries(env).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\u0000\r\n]/.test(value)) throw new Error("Invalid environment entry");
    return `${key}="${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  }).join("\n") + "\n";
  if (!/^[A-Za-z_][A-Za-z0-9_-]*\$?$/.test(plan.user)) throw new Error("Invalid systemd user");
  if ((plan.after ?? []).some((name) => !/^[A-Za-z0-9_.@:-]+\.service$/.test(name))) throw new Error("Invalid dependency unit");
  const dependencies = (plan.after ?? []).length ? `After=${plan.after!.join(" ")}\nRequires=${plan.after!.join(" ")}\n` : "";
  if ([plan.cwd, envPath].some((value) => /[\s%\\]/.test(value))) throw new Error("systemd paths cannot contain whitespace, percent or backslash");
  const exec = [binaryPath, ...plan.args].map(quoteSystemd).join(" ");
  const preStart = plan.preStart ? `ExecStartPre=${plan.preStart.map(quoteSystemd).join(" ")}\n` : "";
  const unitText = `[Unit]\nDescription=Pegas managed service\n${dependencies}[Service]\nType=simple\nUser=${plan.user}\nWorkingDirectory=${plan.cwd}\nEnvironmentFile=${envPath}\n${preStart}ExecStart=${exec}\nRestart=${plan.restart}\nTimeoutStopSec=${plan.stopTimeoutSec}\n[Install]\nWantedBy=multi-user.target\n`;
  const oldUnit = await maybeRead(unitPath);
  const oldEnv = await maybeRead(envPath);
  if (oldUnit?.equals(Buffer.from(unitText)) && oldEnv?.equals(Buffer.from(envText))) {
    const active = spawnSync(paths.systemctl, ["is-active", "--quiet", unit], { stdio: "ignore" });
    if (active.status !== 0) {
      resetFailed(paths, unit);
      command(paths, "start", unit);
    }
    await ready(); return;
  }
  await mkdir(state, { recursive: true, mode: 0o711 });
  await chmod(state, 0o711);
  await mkdir(paths.unitRoot, { recursive: true });
  await atomicWrite(binaryPath, binary, 0o755);
  let changed = false;
  try {
    if (oldUnit) command(paths, "stop", unit);
    changed = true;
    await atomicWrite(envPath, envText, 0o600);
    await atomicWrite(unitPath, unitText, 0o644);
    command(paths, "daemon-reload");
    command(paths, "enable", unit);
    resetFailed(paths, unit);
    command(paths, "start", unit);
    await ready();
  } catch (error) {
    if (changed) {
      try {
        command(paths, "stop", unit);
        if (oldUnit) {
          await atomicWrite(unitPath, oldUnit.toString().replace(/^ExecStartPre=.*\n/gm, ""), 0o644);
          if (oldEnv) await atomicWrite(envPath, oldEnv, 0o600); else await rm(envPath, { force: true });
          command(paths, "daemon-reload");
          resetFailed(paths, unit);
          command(paths, "start", unit);
          await atomicWrite(unitPath, oldUnit, 0o644);
          command(paths, "daemon-reload");
        } else {
          command(paths, "disable", unit);
          await rm(unitPath, { force: true });
          await rm(envPath, { force: true });
          command(paths, "daemon-reload");
        }
      } catch { throw new AggregateError([error], "systemd deployment failed and rollback failed"); }
    }
    throw error;
  }
}

export async function removeSystemdUnit(unit: string, paths: SystemdPaths = defaultPaths): Promise<void> {
  checkUnit(unit);
  const unitPath = path.join(paths.unitRoot, unit);
  if (await maybeRead(unitPath)) {
    command(paths, "stop", unit);
    command(paths, "disable", unit);
    await rm(unitPath, { force: true });
    command(paths, "daemon-reload");
  }
  await rm(path.join(paths.stateRoot, unit), { recursive: true, force: true });
}
