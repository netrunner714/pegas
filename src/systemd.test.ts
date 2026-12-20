import { describe, expect, it } from "bun:test";
import { prepareSystemdPlan } from "./systemd.js";

describe("systemd plan preparation", () => {
  it("rejects a nonexistent executable without changing services", async () => {
    await expect(prepareSystemdPlan("/", { executable: "/no-such-pegas-executable", user: "nobody", restart: "no", stopTimeoutSec: 1 })).rejects.toThrow();
  });
  it("resolves an executable without starting it", async () => {
    const plan = await prepareSystemdPlan("/", { executable: "/bin/sh", user: "nobody", restart: "on-failure", stopTimeoutSec: 5, args: ["-c", "true"] });
    expect(plan.executable).toBe("/bin/sh");
    expect(plan.args).toEqual(["-c", "true"]);
  });
});

import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { installSystemdUnit, removeSystemdUnit } from "./systemd.js";

describe("systemd lifecycle", () => {
  it("installs, avoids unchanged restart, rolls back failed readiness and removes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pegas-systemd-test-"));
    try {
      const log = path.join(root, "calls");
      const systemctl = path.join(root, "systemctl");
      await writeFile(systemctl, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`, { mode: 0o755 });
      const paths = { stateRoot: path.join(root, "state"), unitRoot: path.join(root, "units"), systemctl };
      await mkdir(paths.unitRoot);
      const unit = "pegas-project-prod-api-1234567890abcdef.service";
      const plan = await prepareSystemdPlan("/", { executable: "/bin/sh", user: "nobody", restart: "on-failure", stopTimeoutSec: 5 });
      await installSystemdUnit(unit, plan, { SECRET: "private" }, async () => {}, paths);
      const unitPath = path.join(paths.unitRoot, unit);
      const old = await readFile(unitPath, "utf8");
      expect(old).not.toContain("private");
      expect((await stat(path.join(paths.stateRoot, unit, "environment"))).mode & 0o777).toBe(0o600);
      const before = await readFile(log, "utf8");
      await installSystemdUnit(unit, plan, { SECRET: "private" }, async () => {}, paths);
      expect((await readFile(log, "utf8")).slice(before.length)).toContain("is-active --quiet");
      await expect(installSystemdUnit(unit, { ...plan, args: ["changed"] }, { SECRET: "new" }, async () => { throw new Error("not ready"); }, paths)).rejects.toThrow("not ready");
      expect(await readFile(unitPath, "utf8")).toBe(old);
      expect(await readFile(path.join(paths.stateRoot, unit, "environment"), "utf8")).toContain("private");
      await removeSystemdUnit(unit, paths);
      expect(await stat(unitPath).catch(() => null)).toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

describe("systemd stopped service", () => {
  it("starts an unchanged stopped unit on redeploy", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pegas-stopped-"));
    try {
      const log = path.join(root, "calls");
      const systemctl = path.join(root, "systemctl");
      await writeFile(systemctl, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nif [ "$1" = is-active ]; then exit 3; fi\n`, { mode: 0o755 });
      const paths = { stateRoot: path.join(root, "state"), unitRoot: path.join(root, "units"), systemctl };
      const unit = "pegas-project-prod-api-1234567890abcdef.service";
      const plan = await prepareSystemdPlan("/", { executable: "/bin/sh", user: "nobody", restart: "on-failure", stopTimeoutSec: 5 });
      await installSystemdUnit(unit, plan, {}, async () => {}, paths);
      const before = await readFile(log, "utf8");
      await installSystemdUnit(unit, plan, {}, async () => {}, paths);
      const calls = (await readFile(log, "utf8")).slice(before.length);
      expect(calls).toContain(`reset-failed ${unit}`);
      expect(calls.indexOf(`reset-failed ${unit}`)).toBeLessThan(calls.indexOf(`start ${unit}`));
      expect(calls).toContain(`start ${unit}`);
      expect(calls).not.toContain(`stop ${unit}`);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
