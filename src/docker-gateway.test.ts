import { describe, it, expect, beforeEach, mock } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import util from "node:util";

const execFileSyncCalls: { cmd: string; args: string[]; opts: any }[] = [];
let execSyncImpl: (cmd: string, args: string[]) => string = () => "";
let execFileImpl: (cmd: string, args: string[]) => string = () => "";

const childProcessMock = {
  execFile: Object.assign(
    (...callArgs: any[]) => {
      const cb = callArgs[callArgs.length - 1];
      try {
        const out = execFileImpl(callArgs[0], callArgs[1]);
        setImmediate(() => cb(null, out, ""));
      } catch (e: any) {
        setImmediate(() => cb(e, "", String(e.message)));
      }
    },
    { [util.promisify.custom]: (cmd: string, args: string[]) => Promise.resolve({ stdout: execFileImpl(cmd, args), stderr: "" }) }
  ),
  execFileSync: (cmd: string, args: string[], opts: any) => {
    execFileSyncCalls.push({ cmd, args, opts });
    return execSyncImpl(cmd, args);
  },
  spawn: () => ({ on: () => {} }),
  spawnSync: () => ({ status: 0 }),
  execSync: () => "",
};

mock.module("node:child_process", () => ({ ...childProcessMock, default: childProcessMock }));

const {
  ensureGatewayContainer,
  stopGatewayIfUnused,
  startGatewayContainer,
  getGatewayContainerStatus,
  validateCaddyConfig,
  reloadCaddyConfig,
  PEGAS_GATEWAY_IMAGE,
} = await import("./docker.js");



describe("shared gateway container management", () => {
  let gatewayDir: string;

  beforeEach(() => {
    gatewayDir = fs.mkdtempSync(path.join(os.tmpdir(), "pegas-gw-"));
    execFileSyncCalls.length = 0;
    execSyncImpl = () => "";
    execFileImpl = () => "";
  });

  const profiles = [
    { config: {}, ports: ["80:80", "443:443", "443:443/udp"] },
    { config: { httpsBind: "127.0.0.1", httpsPort: 8443, publishUdp: false }, ports: ["80:80", "127.0.0.1:8443:443"] },
    { config: { httpBind: "127.0.0.1", httpsBind: "127.0.0.1", httpPort: 8081, httpsPort: 8444, publishUdp: false }, ports: ["127.0.0.1:8081:80", "127.0.0.1:8444:443"] },
  ];

  for (const { config, ports } of profiles) {
    it("replaces previous Compose publications with " + ports.join(", "), async () => {
      const previous = process.env.PEGAS_GATEWAY_CONFIG;
      try {
        const file = path.join(gatewayDir, "machine.json");
        fs.writeFileSync(file, JSON.stringify(config));
        process.env.PEGAS_GATEWAY_CONFIG = file;
        const base = "services:\n  caddy:\n    image: caddy\n    ports: [\"9999:443/udp\"]\n";
        fs.writeFileSync(path.join(gatewayDir, "compose.yml"), base);
        const res = await ensureGatewayContainer(gatewayDir);
        expect(res.success).toBe(true);
        const override = execFileSyncCalls[0].opts.input;
        expect(override).toContain("ports: !override " + JSON.stringify(ports));
        expect(fs.readFileSync(path.join(gatewayDir, "compose.yml"), "utf8")).toBe(base);
        if (Bun.which("docker") && Bun.spawnSync(["docker", "compose", "version"]).exitCode === 0) {
          const resolved = Bun.spawnSync(["docker", "compose", "-f", "compose.yml", "-f", "-", "config", "--format", "json"], {
            cwd: gatewayDir, stdin: Buffer.from(override),
          });
          expect(resolved.exitCode).toBe(0);
          const mappings = JSON.parse(resolved.stdout.toString()).services.caddy.ports;
          expect(mappings.map((p: any) =>
            (p.host_ip ? p.host_ip + ":" : "") + p.published + ":" + p.target + (p.protocol === "udp" ? "/udp" : "")
          )).toEqual(ports);
        }
      } finally {
        if (previous === undefined) delete process.env.PEGAS_GATEWAY_CONFIG;
        else process.env.PEGAS_GATEWAY_CONFIG = previous;
      }
    });
  }

  it("compares actual host publications and ignores unbound UDP", async () => {
    const previous = process.env.PEGAS_GATEWAY_CONFIG;
    try {
      const file = path.join(gatewayDir, "machine.json");
      fs.writeFileSync(file, JSON.stringify({ httpsBind: "127.0.0.1", publishUdp: false }));
      process.env.PEGAS_GATEWAY_CONFIG = file;
      const { gatewayReport } = await import("./gateway-report.js");
      const bindings = {
        "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "80" }, { HostIp: "::", HostPort: "80" }],
        "443/tcp": [{ HostIp: "127.0.0.1", HostPort: "443" }],
        "443/udp": null,
      };
      execFileImpl = () => JSON.stringify(bindings);
      expect((await gatewayReport()).drift).toBe(false);
      bindings["443/tcp"][0].HostIp = "0.0.0.0";
      expect((await gatewayReport()).drift).toBe(true);
      execFileImpl = () => { throw new Error("Docker unavailable"); };
      expect((await gatewayReport()).drift).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.PEGAS_GATEWAY_CONFIG;
      else process.env.PEGAS_GATEWAY_CONFIG = previous;
    }
  });

  it("attempts every network and reports the failed attachment", async () => {
    const attempted: string[] = [];
    execFileImpl = (_, args) => {
      if (args[1] === "ls") return "pegas-net-a\npegas-net-b";
      if (args[1] === "connect") {
        attempted.push(args[4]);
        if (args[4] === "pegas-net-a") throw new Error("network unavailable");
      }
      return "";
    };
    const res = await ensureGatewayContainer(gatewayDir);
    expect(res.success).toBe(false);
    expect(res.stderr).toContain("pegas-net-a: network unavailable");
    expect(attempted).toEqual(["pegas-net-a", "pegas-net-b"]);
  });

  it("starts the gateway with an inline override passed via stdin", async () => {
    fs.writeFileSync(path.join(gatewayDir, "compose.yml"), "services: {}\n");
    execFileImpl = (cmd, args) => {
      if (args[0] === "network" && args[1] === "inspect") return '[{"Driver":"bridge","Internal":false}]';
      return "";
    };
    const res = await ensureGatewayContainer(gatewayDir);
    expect(res.success).toBe(true);
    const upCall = execFileSyncCalls.find((c) => c.args[0] === "compose" && c.args.includes("up"));
    expect(upCall).toBeDefined();
    const override = String(upCall!.opts.input);
    expect(override).toContain("pegas.gateway");
    expect(override).toContain("pegas-gateway");
    // the override is never persisted to disk
    expect(fs.readdirSync(gatewayDir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml")).length).toBe(1);
  });

  it("bootstraps Caddyfile, compose.yml and conf.d in an empty gateway directory", async () => {
    execFileImpl = (cmd, args) => {
      if (args[0] === "network" && args[1] === "inspect") return '[{"Driver":"bridge","Internal":false}]';
      return "";
    };
    const res = await ensureGatewayContainer(gatewayDir);
    expect(res.success).toBe(true);
    expect(fs.existsSync(path.join(gatewayDir, "Caddyfile"))).toBe(true);
    expect(fs.existsSync(path.join(gatewayDir, "compose.yml"))).toBe(true);
    expect(fs.existsSync(path.join(gatewayDir, "conf.d"))).toBe(true);
    expect(fs.readFileSync(path.join(gatewayDir, "Caddyfile"), "utf-8")).toContain("import /etc/caddy/conf.d/*.caddy");
  });


  it("issue #6: порты и ACME email шлюза берутся из машинного окружения", async () => {
    const prevPort = process.env.PEGAS_GATEWAY_HTTP_PORT;
    const prevHttps = process.env.PEGAS_GATEWAY_HTTPS_PORT;
    const prevEmail = process.env.PEGAS_ACME_EMAIL;
    process.env.PEGAS_GATEWAY_HTTP_PORT = "8080";
    process.env.PEGAS_GATEWAY_HTTPS_PORT = "8443";
    process.env.PEGAS_ACME_EMAIL = "ops@example.com";
    try {
      execFileImpl = (cmd, args) => {
        if (args[0] === "network" && args[1] === "inspect") return '[{"Driver":"bridge","Internal":false}]';
        return "";
      };
      await ensureGatewayContainer(gatewayDir);
      const caddyfile = fs.readFileSync(path.join(gatewayDir, "Caddyfile"), "utf-8");
      const compose = fs.readFileSync(path.join(gatewayDir, "compose.yml"), "utf-8");
      expect(caddyfile).toContain("email ops@example.com");
      expect(caddyfile).toContain("admin localhost:2019");
      expect(compose).toContain('"8080:80"');
      expect(compose).toContain('"8443:443"');
      expect(compose).toContain('"8443:443/udp"');
    } finally {
      if (prevPort === undefined) delete process.env.PEGAS_GATEWAY_HTTP_PORT; else process.env.PEGAS_GATEWAY_HTTP_PORT = prevPort;
      if (prevHttps === undefined) delete process.env.PEGAS_GATEWAY_HTTPS_PORT; else process.env.PEGAS_GATEWAY_HTTPS_PORT = prevHttps;
      if (prevEmail === undefined) delete process.env.PEGAS_ACME_EMAIL; else process.env.PEGAS_ACME_EMAIL = prevEmail;
    }
  });

  it("issue #13: образ шлюза закреплён по версии, а не плавающим тегом", async () => {
    execFileImpl = (cmd, args) => {
      if (args[0] === "network" && args[1] === "inspect") return '[{"Driver":"bridge","Internal":false}]';
      return "";
    };
    await ensureGatewayContainer(gatewayDir);
    const compose = fs.readFileSync(path.join(gatewayDir, "compose.yml"), "utf-8");
    expect(compose).toContain(`image: ${PEGAS_GATEWAY_IMAGE}`);
    expect(PEGAS_GATEWAY_IMAGE).toMatch(/^caddy:\d+\.\d+\.\d+-alpine$/);
    expect(compose).not.toContain("image: caddy:2-alpine");
  });


  it("после пересоздания восстанавливает подключения ко всем сетям проектов", async () => {
    fs.writeFileSync(path.join(gatewayDir, "compose.yml"), "services: {}\n");
    const connections: string[][] = [];
    execFileImpl = (cmd, args) => {
      if (args[0] === "network" && args[1] === "inspect") return '[{"Driver":"bridge","Internal":false}]';
      if (args[0] === "network" && args[1] === "ls") return "pegas-net-a\npegas-net-b\npegas-network\n";
      if (args[0] === "network" && args[1] === "connect") { connections.push(args); return ""; }
      return "";
    };
    const res = await ensureGatewayContainer(gatewayDir);
    expect(res.success).toBe(true);
    expect(connections.map((args) => args[args.length - 2])).toEqual(["pegas-net-a", "pegas-net-b"]);
  });

  it("does not overwrite an existing gateway Caddyfile", async () => {
    fs.writeFileSync(path.join(gatewayDir, "compose.yml"), "services: {}\n");
    fs.writeFileSync(path.join(gatewayDir, "Caddyfile"), "# custom\n");
    execFileImpl = (cmd, args) => {
      if (args[0] === "network" && args[1] === "inspect") return '[{"Driver":"bridge","Internal":false}]';
      return "";
    };
    await ensureGatewayContainer(gatewayDir);
    expect(fs.readFileSync(path.join(gatewayDir, "Caddyfile"), "utf-8")).toBe("# custom\n");
  });

  it("translates docker bind errors into a clear gateway diagnostic", async () => {
    fs.writeFileSync(path.join(gatewayDir, "docker-compose.yml"), "services: {}\n");
    execFileImpl = (cmd, args) => {
      if (args[0] === "network" && args[1] === "inspect") return '[{"Driver":"bridge","Internal":false}]';
      return "";
    };
    execSyncImpl = (cmd, args) => {
      if (args[0] === "compose") throw Object.assign(new Error("bind failed"), { stderr: "Error response from daemon: driver failed binding: port is already allocated" });
      return "";
    };
    const res = await ensureGatewayContainer(gatewayDir);
    expect(res.success).toBe(false);
    expect(res.stderr).toContain("Shared Caddy Gateway cannot bind a configured host port");
  });

  it("retains the gateway while other pegas project containers exist (including stopped ones)", async () => {
    execFileImpl = (cmd, args) => {
      if (args[0] === "ps" && args.includes("-aq")) return "abc123\n";
      return "";
    };
    const res = await stopGatewayIfUnused(gatewayDir);
    expect(res.success).toBe(true);
    expect(res.stdout).toContain("Gateway retained");
  });

  it("stops running gateway containers when no project holders remain", async () => {
    const stopped: string[] = [];
    execFileImpl = (cmd, args) => {
      if (args[0] === "ps" && args.includes("-aq")) return "";
      if (args[0] === "ps") return "gw1\ngw2\n";
      if (args[0] === "inspect") return gatewayDir;
      if (args[0] === "stop") { stopped.push(args.join(" ")); return ""; }
      return "";
    };
    const res = await stopGatewayIfUnused(gatewayDir);
    expect(res.success).toBe(true);
    expect(res.stdout).toContain("Shared Gateway stopped");
    expect(stopped[0]).toContain("gw1");
    expect(stopped[0]).toContain("gw2");
  });

  it("не останавливает шлюз, принадлежащий другому каталогу", async () => {
    const stopped: string[] = [];
    execFileImpl = (cmd, args) => {
      if (args[0] === "ps" && args.includes("-aq")) return "";
      if (args[0] === "ps") return "foreign-gw\n";
      if (args[0] === "inspect") return "/some/other/gateway";
      if (args[0] === "stop") { stopped.push(args.join(" ")); return ""; }
      return "";
    };
    const res = await stopGatewayIfUnused(gatewayDir);
    expect(res.success).toBe(true);
    expect(res.stdout).toContain("already stopped");
    expect(stopped.length).toBe(0);
  });

  it("reports an already-stopped gateway without calling docker stop", async () => {
    const stopped: string[] = [];
    execFileImpl = (cmd, args) => {
      if (args[0] === "ps" && args.includes("-aq")) return "";
      if (args[0] === "ps") return "";
      if (args[0] === "stop") { stopped.push(args.join(" ")); return ""; }
      return "";
    };
    const res = await stopGatewayIfUnused(gatewayDir);
    expect(res.success).toBe(true);
    expect(res.stdout).toContain("Gateway is already stopped");
    expect(stopped.length).toBe(0);
  });

  it("delegates validate/reload/status to docker compose in the gateway directory", async () => {
    const seenExec: string[][] = [];
    execFileImpl = (cmd, args) => {
      seenExec.push(args);
      return "";
    };
    const validate = await validateCaddyConfig(gatewayDir);
    const reload = await reloadCaddyConfig(gatewayDir);
    const status = await getGatewayContainerStatus(gatewayDir);
    const started = await startGatewayContainer(gatewayDir);
    expect(validate.success).toBe(true);
    expect(reload.success).toBe(true);
    expect(status.success).toBe(true);
    expect(started.success).toBe(true);
    expect(seenExec.some((a) => a.includes("validate"))).toBe(true);
    expect(seenExec.some((a) => a.includes("reload"))).toBe(true);
    expect(seenExec.some((a) => a.includes("up") && a.includes("-d"))).toBe(true);
  });
});