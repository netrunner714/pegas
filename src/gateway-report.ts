import { runCommand } from "./docker.js";
import { gatewayRuntimeSettings } from "./gateway-settings.js";

export async function gatewayReport() {
  const configured = gatewayRuntimeSettings();
  const result = await runCommand("docker", ["inspect", "--format", "{{json .NetworkSettings.Ports}}", "pegas-gateway"]);
  const actual: { target: string; address: string; port: number }[] = [];
  if (result.success) {
    try {
      const ports = JSON.parse(result.stdout);
      for (const [target, bindings] of Object.entries(ports)) {
        if (!Array.isArray(bindings)) continue; // Exposed but unpublished.
        for (const binding of bindings) actual.push({ target, address: binding.HostIp, port: Number(binding.HostPort) });
      }
      const expected = [
        { target: "80/tcp", address: configured.httpBind, port: configured.httpPort },
        { target: "443/tcp", address: configured.httpsBind, port: configured.httpsPort },
        ...(configured.publishUdp ? [{ target: "443/udp", address: configured.httpsBind, port: configured.httpsPort }] : []),
      ];
      const matches = (want: typeof expected[number], got: typeof actual[number]) =>
        want.target === got.target && want.port === got.port &&
        (want.address ? want.address === got.address : ["0.0.0.0", "::"].includes(got.address));
      const drift = expected.some(w => !actual.some(a => matches(w, a))) || actual.some(a => !expected.some(w => matches(w, a)));
      return { configured, actual, portDrift: drift };
    } catch {}
  }
  return { configured, actual: null, portDrift: null };
}
