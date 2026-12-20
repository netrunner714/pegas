import childProcess from "node:child_process";
import { createHash } from "node:crypto";

export function unitPrefix(runtimeId: string, scenario?: string): string {
  const id = createHash("sha256").update(runtimeId).digest("hex").slice(0, 16);
  const scope = scenario === undefined ? "" : createHash("sha256").update(scenario).digest("hex").slice(0, 16) + "-";
  return `pegas-${id}-${scope}`;
}

export function systemdUnitName(runtimeId: string, scenario: string, service: string): string {
  const identity = JSON.stringify([runtimeId, scenario, service]);
  const suffix = createHash("sha256").update(identity).digest("hex").slice(0, 16);
  const label = [scenario, service].map(s => s.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60)).join("-");
  return `${unitPrefix(runtimeId, scenario)}${label}-${suffix}.service`;
}

export function getSystemdStatus(unit: string) {
  const result = childProcess.spawnSync("systemctl", [
    "show", "--property=ActiveState,SubState,UnitFileState", "--", unit,
  ], { encoding: "utf8", timeout: 3000 });
  const fields = new Map((result.status === 0 ? result.stdout ?? "" : "").split("\n").map(line => {
    const [key, value] = line.split("=");
    return [key, value] as const;
  }));
  return {
    active: fields.get("ActiveState") || "unknown",
    sub: fields.get("SubState") || "unknown",
    enabled: fields.get("UnitFileState") || "unknown",
  };
}
