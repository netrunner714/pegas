import { gatewayPorts, gatewayRuntimeSettings } from "./gateway-settings.js";
import { runCommand } from "./docker.js";

/** Docker reports unbound container ports as null and may expand a wildcard to two addresses. */
export async function gatewayReport() {
  const settings = gatewayRuntimeSettings();
  const desired = gatewayPorts(settings);
  const result = await runCommand("docker", ["inspect", "--format", "{{json .NetworkSettings.Ports}}", "pegas-gateway"]);
  if (!result.success) return { settings, desired, published: null, drift: null };
  try {
    const ports = JSON.parse(result.stdout) as Record<string, { HostIp: string; HostPort: string }[] | null>;
    const published: string[] = [];
    const normalized = new Set<string>();
    for (const [container, bindings] of Object.entries(ports)) {
      for (const { HostIp, HostPort } of bindings ?? []) {
        const suffix = HostPort + ":" + container.replace(/\/tcp$/, "");
        const address = HostIp.includes(":") ? "[" + HostIp + "]" : HostIp;
        const binding = address + ":" + suffix;
        published.push(binding);
        const wildcard = !HostIp || HostIp === "0.0.0.0" || HostIp === "::";
        normalized.add(wildcard && desired.includes(suffix) ? suffix : binding);
      }
    }
    return { settings, desired, published, drift: desired.length !== normalized.size || desired.some(port => !normalized.has(port)) };
  } catch {
    return { settings, desired, published: null, drift: null };
  }
}
