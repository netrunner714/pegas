import { RouteSnippetOptions } from "./types.js";
import { serializeRouteMeta } from "./route-meta.js";

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface CorsOriginPolicy {
  /** Разрешать localhost/127.0.0.1: только development-сценарий (issue #12). */
  allowLocalhost?: boolean;
}

export function buildCorsOriginRegex(
  domains: string[] = [],
  customOrigins?: string[],
  policy: CorsOriginPolicy = {}
): string {
  const parts: string[] = [];
  const seen = new Set<string>();

  for (const d of domains) {
    const clean = d.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      parts.push(escapeRegexLiteral(clean));
    }
  }

  // localhost/127.0.0.1 — только для development (issue #12): production
  // не должен доверять локальным origin, они не входят в объявленные домены.
  if (policy.allowLocalhost) {
    if (!seen.has("localhost")) {
      seen.add("localhost");
      parts.push("localhost(:\\d+)?");
    }
    if (!seen.has("127.0.0.1")) {
      seen.add("127.0.0.1");
      parts.push("127\\.0\\.0\\.1(:\\d+)?");
    }
  }

  if (customOrigins && customOrigins.length > 0) {
    for (const o of customOrigins) {
      const clean = o.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        parts.push(escapeRegexLiteral(clean));
      }
    }
  }

  return `^https?:\\/\\/(${parts.join("|")})$`;
}

function isLocalDomain(domain: string): boolean {
  const clean = domain.toLowerCase();
  return (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".test") ||
    clean.endsWith(".internal") ||
    /^(\d{1,3}\.){3}\d{1,3}$/.test(clean) ||
    clean.includes(":")
  );
}

function isSubdomainOrIp(domain: string): boolean {
  // If IP address
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(domain) || domain.includes(":")) {
    return true;
  }
  // Local development domains never have www redirects
  if (
    domain === "localhost" ||
    domain.endsWith(".localhost") ||
    domain.endsWith(".test") ||
    domain.endsWith(".local") ||
    domain.endsWith(".internal")
  ) {
    return true;
  }
  // If starts with www.
  if (domain.startsWith("www.")) {
    return true;
  }
  // Check dot parts (e.g., example.com -> 2 parts, api.example.com -> 3 parts)
  const parts = domain.split(".");
  return parts.length > 2;
}

export function generateCaddyfileSnippet(options: RouteSnippetOptions): string {
  const {
    domain,
    upstream,
    spa = false,
    apiUpstream,
    apiPrefix = "/api/*",
    noWww = false,
    security = true,
    routes,
    pathRoutes,
    cors,
    corsOrigins,
    acmeEmail,
    allowLocalhost = false,
    meta,
  } = options;

  const lines: string[] = [];

  const appendPathRoutes = (fallback: string, corsHeaders: string[], corsHeaderDown: string[]) => {
    const sorted = [...(pathRoutes ?? [])].sort((a, b) =>
      b.path.length - a.path.length || (a.match === b.match ? 0 : a.match === "exact" ? -1 : 1),
    );
    for (const [i, rule] of sorted.entries()) {
      const matcher = rule.match === "prefix" ? `${rule.path} ${rule.path}/*` : rule.path;
      lines.push(`    @pegas_path_${i} path ${matcher}`);
    }
    lines.push("    route {");
    for (const [i, rule] of sorted.entries()) {
      lines.push(`        handle @pegas_path_${i} {`);
      lines.push(...corsHeaders.map((line) => `            ${line}`));
      if (rule.stripPrefix) lines.push(`            uri strip_prefix ${rule.path}`);
      lines.push(`            reverse_proxy ${rule.upstream} {`);
      lines.push(...corsHeaderDown.map((line) => `                ${line}`));
      lines.push("            }");
      lines.push("        }");
    }
    lines.push("        handle {");
    lines.push(...corsHeaders.map((line) => `            ${line}`));
    lines.push(`            reverse_proxy ${fallback} {`);
    lines.push(...corsHeaderDown.map((line) => `                ${line}`));
    lines.push("            }");
    lines.push("        }");
    lines.push("    }");
  };

  // WWW -> Root redirect (only for 2nd-level domains if noWww is false)
  if (!noWww && !isSubdomainOrIp(domain)) {
    lines.push(`www.${domain} {`);
    lines.push(`    redir https://${domain}{uri} permanent`);
    lines.push(`}`);
    lines.push(``);
  }

  // Метаданные маршрута (issue #30) — комментарий непосредственно перед основным
  // блоком: `pegas status` читает из него сервис, сценарий и драйвер. Ставится
  // ПОСЛЕ www-редиректа, чтобы комментарий принадлежал блоку с reverse_proxy.
  if (meta) {
    const metaLine = serializeRouteMeta(meta);
    if (metaLine) lines.push(metaLine);
  }

  // Main domain block
  lines.push(`${domain} {`);

  // issue #6: ACME email проекта применяется к публичным доменам site-level
  // issuer-ом (глобальный email шлюза остаётся машинным значением).
  if (acmeEmail && !isLocalDomain(domain)) {
    lines.push("");
    lines.push("    tls {");
    lines.push("        issuer acme {");
    lines.push(`            email ${acmeEmail}`);
    lines.push("        }");
    lines.push("    }");
  }

  // Upstream routing
  if (cors) {
    const corsOpts = typeof cors === "object" && !Array.isArray(cors) && cors !== null ? cors : {};
    const customOrigins = Array.isArray(cors) ? cors : corsOpts.origins;
    const origins = corsOrigins || [];
    const methods = corsOpts.methods || ["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"];
    const headers = corsOpts.headers || [
      "Content-Type",
      "Authorization",
      "x-telegram-init-data",
      "X-Requested-With",
      "Accept",
      "Origin",
      "x-grpc-web",
      "x-user-agent",
      "grpc-timeout",
    ];
    const credentials = corsOpts.credentials !== false;
    const maxAge = corsOpts.maxAge ?? 86400;
    const exposeHeaders = corsOpts.exposeHeaders || [
      "ETag",
      "grpc-status",
      "grpc-message",
      "grpc-status-details-bin",
    ];

    const regexPattern = buildCorsOriginRegex(origins, customOrigins, { allowLocalhost });

    lines.push(`    encode gzip zstd`);
    lines.push(``);
    lines.push(`    @cors_origin header_regexp Origin ${regexPattern}`);
    lines.push(`    @cors_preflight {`);
    lines.push(`        method OPTIONS`);
    lines.push(`        header_regexp Origin ${regexPattern}`);
    lines.push(`    }`);
    lines.push(`    handle @cors_preflight {`);
    lines.push(`        header Access-Control-Allow-Origin "{header.Origin}"`);
    lines.push(`        header Access-Control-Allow-Methods "${methods.join(", ")}"`);
    lines.push(`        header Access-Control-Allow-Headers "${headers.join(", ")}"`);
    if (exposeHeaders && exposeHeaders.length > 0) {
      lines.push(`        header Access-Control-Expose-Headers "${exposeHeaders.join(", ")}"`);
    }
    if (credentials) {
      lines.push(`        header Access-Control-Allow-Credentials "true"`);
    }
    lines.push(`        header Access-Control-Max-Age "${maxAge}"`);
    lines.push(`        header Vary "Origin"`);
    lines.push(`        respond "" 204`);
    lines.push(`    }`);
    lines.push(``);

    const corsHeaderDown = [
      `            header_down -Access-Control-Allow-Origin`,
      `            header_down -Access-Control-Allow-Credentials`,
      `            header_down -Access-Control-Allow-Methods`,
      `            header_down -Access-Control-Allow-Headers`,
      `            header_down -Access-Control-Expose-Headers`,
    ].join("\n");

    if (pathRoutes?.length) {
      const headers = [
        'header @cors_origin Access-Control-Allow-Origin "{header.Origin}"',
        'header @cors_origin Vary "Origin"',
      ];
      if (credentials) headers.push('header @cors_origin Access-Control-Allow-Credentials "true"');
      if (exposeHeaders?.length) headers.push(`header @cors_origin Access-Control-Expose-Headers "${exposeHeaders.join(", ")}"`);
      appendPathRoutes(upstream || "app:3000", headers, corsHeaderDown.trim().split("\n").map((line) => line.trim()));
    } else {
      if (routes && Object.keys(routes).length > 0) {
        for (const [pathPrefix, target] of Object.entries(routes)) {
          const targetUpstream = typeof target === "string" ? target : target.to;
          lines.push(`    handle ${pathPrefix} {`);
          lines.push(`        header @cors_origin Access-Control-Allow-Origin "{header.Origin}"`);
          lines.push(`        header @cors_origin Vary "Origin"`);
          if (credentials) {
            lines.push(`        header @cors_origin Access-Control-Allow-Credentials "true"`);
          }
          if (exposeHeaders && exposeHeaders.length > 0) {
            lines.push(`        header @cors_origin Access-Control-Expose-Headers "${exposeHeaders.join(", ")}"`);
          }
          lines.push(`        reverse_proxy ${targetUpstream} {`);
          lines.push(corsHeaderDown);
          lines.push(`        }`);
          lines.push(`    }`);
          lines.push(``);
        }
      }

      lines.push(`    handle {`);
      lines.push(`        header @cors_origin Access-Control-Allow-Origin "{header.Origin}"`);
      lines.push(`        header @cors_origin Vary "Origin"`);
      if (credentials) {
        lines.push(`        header @cors_origin Access-Control-Allow-Credentials "true"`);
      }
      if (exposeHeaders && exposeHeaders.length > 0) {
        lines.push(`        header @cors_origin Access-Control-Expose-Headers "${exposeHeaders.join(", ")}"`);
      }
      lines.push(`        reverse_proxy ${upstream || "app:3000"} {`);
      lines.push(corsHeaderDown);
      lines.push(`        }`);
      lines.push(`    }`);
    }
  } else if (pathRoutes?.length) {
    lines.push("    encode gzip zstd");
    appendPathRoutes(upstream || "app:80", [], []);
  } else if (routes && Object.keys(routes).length > 0) {
    lines.push(`    encode gzip zstd`);
    lines.push(``);
    for (const [pathPrefix, target] of Object.entries(routes)) {
      const targetUpstream = typeof target === "string" ? target : target.to;
      lines.push(`    handle ${pathPrefix} {`);
      lines.push(`        reverse_proxy ${targetUpstream}`);
      lines.push(`    }`);
      lines.push(``);
    }
    lines.push(`    handle {`);
    lines.push(`        reverse_proxy ${upstream || "app:80"}`);
    lines.push(`    }`);
  } else if (spa && apiUpstream) {
    lines.push(`    encode gzip zstd`);
    lines.push(``);
    lines.push(`    handle ${apiPrefix} {`);
    lines.push(`        reverse_proxy ${apiUpstream}`);
    lines.push(`    }`);
    lines.push(``);
    lines.push(`    handle {`);
    lines.push(`        reverse_proxy ${upstream || "app:80"}`);
    lines.push(`    }`);
  } else {
    lines.push(`    reverse_proxy ${upstream || "app:3000"}`);
    lines.push(``);
    lines.push(`    encode gzip zstd`);
  }

  // Security headers
  if (security) {
    lines.push(``);
    lines.push(`    header {`);
    lines.push(`        Strict-Transport-Security "max-age=31536000; includeSubDomains; preload"`);
    lines.push(`        X-Content-Type-Options nosniff`);
    lines.push(`        Referrer-Policy strict-origin-when-cross-origin`);
    lines.push(`    }`);
  }

  lines.push(`}`);
  lines.push(``);

  return lines.join("\n");
}
