import { describe, expect, it, mock } from "bun:test";
let output = "ActiveState=active\nSubState=running\nUnitFileState=enabled\n";
let status = 0;
const calls: unknown[] = [];
mock.module("node:child_process", () => ({ default: { spawnSync: (...args: unknown[]) => { calls.push(args); return { status, stdout: output }; } } }));
const { getSystemdStatus, systemdUnitName, unitPrefix } = await import("./systemd-info.js");

describe("systemd service identity and status", () => {
  it("isolates project, scenario and service names deterministically", () => {
    const name = systemdUnitName("project", "production", "api");
    expect(name.startsWith(unitPrefix("project", "production"))).toBe(true);
    expect(name).toBe(systemdUnitName("project", "production", "api"));
    expect(name).not.toBe(systemdUnitName("other", "production", "api"));
    expect(name).not.toBe(systemdUnitName("project", "stage", "api"));
    expect(name).not.toBe(systemdUnitName("project", "production", "worker"));
  });
  it("parses systemctl output and fails closed on command error", () => {
    expect(getSystemdStatus("test.service")).toEqual({ active: "active", sub: "running", enabled: "enabled" });
    expect(calls.length).toBe(1);
    status = 1;
    expect(getSystemdStatus("test.service")).toEqual({ active: "unknown", sub: "unknown", enabled: "unknown" });
  });
});
