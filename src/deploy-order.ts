import type { ServiceContract } from "./types.js";

/** A dependency must be ready before starting its consumer, across driver boundaries. */
export function deployOrder(services: Record<string, ServiceContract>, scenario: string): string[] {
  const order: string[] = [];
  const visiting = new Set<string>();
  const done = new Set<string>();
  function visit(name: string) {
    if (done.has(name)) return;
    if (visiting.has(name)) throw new Error(`dependsOn cycle: ${[...visiting, name].join(" -> ")}`);
    const service = services[name];
    if (!service?.runtime?.[scenario] || service.runtime[scenario].driver === "bun") return;
    visiting.add(name);
    for (const dep of Object.keys(service.dependsOn?.[scenario] ?? {})) visit(dep);
    visiting.delete(name);
    done.add(name);
    order.push(name);
  }
  for (const name of Object.keys(services)) visit(name);
  return order;
}
