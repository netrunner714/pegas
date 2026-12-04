import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { gatewayPorts, gatewayRuntimeSettings } from "./gateway-settings.js";
export { gatewayRuntimeSettings } from "./gateway-settings.js";
import { promisify } from "node:util";
import { PEGAS_CADDY_VERSION } from "./binary.js";

/**
 * Образ общего шлюза закреплён по версии (issue #13): плавающий `caddy:2-alpine`
 * позволял незаметно подменить runtime при перезапуске.
 */
export const PEGAS_GATEWAY_IMAGE = `caddy:${PEGAS_CADDY_VERSION}-alpine`;

const execFileAsync = promisify(execFile);

export interface CommandResult {
  success: boolean;
  stdout: string;
  stderr: string;
}

export async function runCommand(
  cmd: string,
  args: string[],
  cwd?: string
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { cwd });
    return { success: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err: any) {
    return {
      success: false,
      stdout: (err.stdout || "").toString().trim(),
      stderr: (err.stderr || err.message || "").toString().trim(),
    };
  }
}

export async function checkDocker(): Promise<boolean> {
  const res = await runCommand("docker", ["info", "--format", "{{.ServerVersion}}"]);
  return res.success;
}

export async function checkDockerCompose(): Promise<boolean> {
  const res = await runCommand("docker", ["compose", "version"]);
  return res.success;
}

export async function ensureDockerNetwork(networkName = "pegas-network"): Promise<boolean> {
  const inspectNetwork = async (): Promise<boolean> => {
    const inspect = await runCommand("docker", ["network", "inspect", networkName]);
    if (!inspect.success) return false;
    try {
      const networks = JSON.parse(inspect.stdout);
      return Array.isArray(networks) && networks.length > 0 && networks[0].Driver === "bridge" && !networks[0].Internal;
    } catch {
      return false;
    }
  };

  if (await inspectNetwork()) return true;
  const create = await runCommand("docker", ["network", "create", "--driver", "bridge", "--label", "pegas.managed=true", networkName]);
  if (create.success) return true;
  // Another process may have created the shared network between inspect/create.
  return await inspectNetwork();
}

export async function validateCaddyConfig(gatewayDir: string): Promise<CommandResult> {
  return await runCommand(
    "docker",
    ["compose", "exec", "-T", "caddy", "caddy", "validate", "--config", "/etc/caddy/Caddyfile"],
    gatewayDir
  );
}

export async function reloadCaddyConfig(gatewayDir: string): Promise<CommandResult> {
  return await runCommand(
    "docker",
    ["compose", "exec", "-T", "caddy", "caddy", "reload", "--config", "/etc/caddy/Caddyfile"],
    gatewayDir
  );
}

export async function startGatewayContainer(gatewayDir: string): Promise<CommandResult> {
  return await runCommand("docker", ["compose", "up", "-d"], gatewayDir);
}

export async function getGatewayContainerStatus(gatewayDir: string): Promise<CommandResult> {
  return await runCommand("docker", ["compose", "ps", "--format", "json"], gatewayDir);
}

async function findGatewayComposeFile(gatewayDir: string): Promise<string | null> {
  for (const file of ["compose.yml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml"]) {
    try {
      await fs.access(path.join(gatewayDir, file));
      return file;
    } catch {}
  }
  return null;
}

/**
 * Первый запуск на сервере: создаёт каталог шлюза со стандартным Caddyfile,
 * Compose-файлом и conf.d. Существующие файлы никогда не перезаписываются.
 */
export async function ensureGatewayFiles(gatewayDir: string, settings = gatewayRuntimeSettings()): Promise<void> {
  const caddyfilePath = path.join(gatewayDir, "Caddyfile");
  try {
    await fs.access(caddyfilePath);
  } catch {
    await fs.mkdir(path.join(gatewayDir, "conf.d"), { recursive: true });
    const caddyfile = [
      "{",
      settings.file ? `    email {$PEGAS_ACME_EMAIL:${settings.acmeEmail}}` : `    email ${settings.acmeEmail}`,
      // Admin endpoint нужен pegas reload; наружу он не публикуется.
      "    admin localhost:2019",
      "}",
      "",
      "import /etc/caddy/conf.d/*.caddy",
      "",
    ].join("\n");
    await fs.writeFile(caddyfilePath, caddyfile, "utf-8");
  }

  const composePath = path.join(gatewayDir, "compose.yml");
  if (await findGatewayComposeFile(gatewayDir)) return;
  const compose = [
    "services:",
    "  caddy:",
    `    image: ${PEGAS_GATEWAY_IMAGE}`,
    "    container_name: pegas-gateway",
    "    restart: unless-stopped",
    "    ports:",
    ...gatewayPorts(settings).map(port => `      - "${port}"`),
    "    volumes:",
    "      - ./Caddyfile:/etc/caddy/Caddyfile:ro",
    "      - ./conf.d:/etc/caddy/conf.d:ro",
    "      - caddy_data:/data",
    "      - caddy_config:/config",
    "    extra_hosts:",
    "      - \"host.docker.internal:host-gateway\"",
    "    networks:",
    "      - pegas-network",
    "",
    "networks:",
    "  pegas-network:",
    "    external: true",
    "",
    "volumes:",
    "  caddy_data:",
    "  caddy_config:",
    "",
  ].join("\n");
  await fs.writeFile(composePath, compose, "utf-8");
}

/**
 * Starts the machine-wide Caddy service and attaches it to the shared network.
 * The Compose override is passed through stdin and never persisted.
 */

/**
 * Подключает контейнер к сети с опциональным alias (issue #10).
 * Идемпотентно: уже существующее подключение считается успехом.
 */
export async function connectContainerToNetwork(
  containerName: string,
  networkName: string,
  alias?: string
): Promise<CommandResult> {
  const args = ["network", "connect"];
  if (alias) args.push("--alias", alias);
  args.push(networkName, containerName);
  const result = await runCommand("docker", args);
  if (!result.success && /already exists|already connected/i.test(result.stderr + result.stdout)) {
    return { success: true, stdout: result.stdout, stderr: "" };
  }
  return result;
}

/** Подключает контейнер к сети с набором alias'ов (issue #8: стабильные имена слота). */
export async function attachContainerWithAliases(
  containerName: string,
  networkName: string,
  aliases: string[]
): Promise<CommandResult> {
  const args = ["network", "connect"];
  for (const alias of aliases) args.push("--alias", alias);
  args.push(networkName, containerName);
  const result = await runCommand("docker", args);
  if (!result.success && /already exists|already connected/i.test(result.stderr + result.stdout)) {
    return { success: true, stdout: result.stdout, stderr: "" };
  }
  return result;
}

/** Переподключает контейнер к сети, заменяя набор alias'ов (идемпотентно). */
export async function reconnectContainerWithAliases(
  containerName: string,
  networkName: string,
  aliases: string[]
): Promise<CommandResult> {
  const disconnect = await runCommand("docker", ["network", "disconnect", networkName, containerName]);
  if (!disconnect.success && !/is not connected|No such container/i.test(disconnect.stderr + disconnect.stdout)) {
    return disconnect;
  }
  return attachContainerWithAliases(containerName, networkName, aliases);
}

/** Шлюз подключается к private network проекта, чтобы маршрутизировать upstream. */
export async function attachGatewayToNetwork(networkName: string): Promise<CommandResult> {
  return connectContainerToNetwork("pegas-gateway", networkName, "pegas-gateway");
}


/**
 * После пересоздания шлюза Docker теряет динамические подключения к сетям
 * проектов (они не описаны в его compose). Восстанавливаем их по именам
 * `pegas-net-*`: иначе маршруты всех проектов отдают 502 до повторного connect.
 */
async function attachGatewayToExistingProjectNetworks(): Promise<void> {
  const listed = await runCommand("docker", [
    "network", "ls", "--filter", "name=pegas-net-", "--format", "{{.Name}}",
  ]);
  if (!listed.success) throw new Error("Could not list project networks: " + listed.stderr);
  const networks = listed.stdout
    .split(/\s+/)
    .filter((name) => name.startsWith("pegas-net-"));
  const errors: string[] = [];
  for (const network of networks) {
    const result = await attachGatewayToNetwork(network);
    if (!result.success) errors.push(network + ": " + result.stderr);
  }
  if (errors.length) throw new Error("Gateway network restoration failed: " + errors.join(", "));
}

export async function ensureGatewayContainer(gatewayDir: string): Promise<CommandResult> {
  const settings = gatewayRuntimeSettings();
  await ensureGatewayFiles(gatewayDir, settings);

  if (settings.file) {
    const caddyfile = await fs.readFile(path.join(gatewayDir, "Caddyfile"), "utf8");
    const email = caddyfile.match(/^\s*email\s+(\S+)\s*$/m)?.[1];
    if (email !== settings.acmeEmail && !/^\{\$PEGAS_ACME_EMAIL(?::[^}]+)?\}$/.test(email ?? "")) {
      return { success: false, stdout: "", stderr: "Gateway Caddyfile ACME email differs from machine configuration. Set the global email directive to {$PEGAS_ACME_EMAIL} before applying." };
    }
  }
  const networkReady = await ensureDockerNetwork("pegas-network");
  if (!networkReady) {
    return { success: false, stdout: "", stderr: "Could not create or inspect the shared Docker network 'pegas-network'." };
  }

  const composeFile = await findGatewayComposeFile(gatewayDir);
  if (!composeFile) {
    return { success: false, stdout: "", stderr: `No Compose file found in shared Gateway directory: ${gatewayDir}` };
  }

  const service = {
    labels: { "pegas.gateway": "true", "pegas.gateway-dir": gatewayDir },
    networks: { "pegas-network": { aliases: ["pegas-gateway"] } },
  };
  const override = settings.file ? [
    "services:", "  caddy:",
    "    labels: " + JSON.stringify(service.labels),
    "    networks: " + JSON.stringify(service.networks),
    "    environment: " + JSON.stringify({ PEGAS_ACME_EMAIL: settings.acmeEmail }),
    "    ports: !override " + JSON.stringify(gatewayPorts(settings)),
    "networks:", '  pegas-network: {external: true, name: "pegas-network"}',
  ].join("\n") : JSON.stringify({
    services: {
      caddy: service,
    },
    networks: {
      "pegas-network": { external: true, name: "pegas-network" },
    },
  });

  try {
    execFileSync("docker", [
      "compose", "--project-directory", gatewayDir,
      "-f", composeFile, "-f", "-", "up", "-d", "caddy",
    ], {
      cwd: gatewayDir,
      input: override,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    // issue: reconnect to project networks lost on container recreation.
    await attachGatewayToExistingProjectNetworks();
    return { success: true, stdout: "", stderr: "" };
  } catch (error: any) {
    const stdout = (error?.stdout || "").toString().trim();
    const stderr = (error?.stderr || error?.message || "Failed to start shared Gateway.").toString().trim();
    if (/port is already allocated|address already in use|failed to bind|bind: permission denied/i.test(stderr)) {
      return { success: false, stdout, stderr: "Shared Caddy Gateway cannot bind a configured host port. Free the conflicting port and retry. Docker reported: " + stderr };
    }
    return { success: false, stdout, stderr };
  }
}

/**
 * A stopped project still holds the Gateway dependency. Only when no
 * route files in conf.d and no containers (running or stopped) carry
 * pegas.project may the Gateway stop.
 */
export async function stopGatewayIfUnused(gatewayDir: string): Promise<CommandResult> {
  const confDir = path.join(gatewayDir, "conf.d");
  try {
    const files = await fs.readdir(confDir);
    const routeFiles = files.filter((f) => f.endsWith(".caddy"));
    if (routeFiles.length > 0) {
      return { success: true, stdout: "Gateway retained: active route configurations exist.", stderr: "" };
    }
  } catch {}

  const holders = await runCommand("docker", [
    "ps", "-aq", "--filter", "label=pegas.project",
  ]);
  if (!holders.success) return holders;
  if (holders.stdout.trim()) return { success: true, stdout: "Gateway retained: other Pegas project containers still exist.", stderr: "" };

  const gatewayContainers = await runCommand("docker", [
    "ps", "-q", "--filter", "label=pegas.gateway=true",
  ]);
  if (!gatewayContainers.success) return gatewayContainers;
  const ids = gatewayContainers.stdout.split(/\s+/).filter(Boolean);
  if (ids.length === 0) return { success: true, stdout: "Gateway is already stopped.", stderr: "" };

  // issue: несколько каталогов шлюза (тесты, альтернативный PEGAS_DIR) не должны
  // останавливать чужой работающий шлюз. Останавливаем только свой контейнер.
  const owned: string[] = [];
  for (const id of ids) {
    const inspected = await runCommand("docker", [
      "inspect", id, "--format", '{{index .Config.Labels "pegas.gateway-dir"}}',
    ]);
    if (inspected.success && inspected.stdout.trim() === gatewayDir) owned.push(id);
  }
  if (owned.length === 0) {
    return { success: true, stdout: "Gateway is already stopped.", stderr: "" };
  }

  const stopped = await runCommand("docker", ["stop", ...owned]);
  if (!stopped.success) return stopped;
  return { success: true, stdout: "Shared Gateway stopped: no Pegas projects depend on it.", stderr: "" };
}