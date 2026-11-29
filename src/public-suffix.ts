/**
 * Public Suffix List: минимальный встроенный набор (issue #17).
 *
 * Полный PSL — десятки тысяч записей; встраивать его целиком в zero-dependency
 * CLI нецелесообразно. Здесь закреплены многоуровневые ICANN-суффиксы и
 * распространённые private-суффиксы платформ, на которых стоят проекты.
 * Неизвестный суффикс трактуется как обычный домен (последние две метки).
 *
 * Явный cookie-домен всегда можно задать через PEGAS_COOKIE_DOMAIN — это
 * документированный выход для зон вне встроенного списка.
 */

/** Многоуровневые публичные суффиксы (ICANN + популярные private). */
export const PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // ICANN, популярные зоны
  "co.uk", "org.uk", "me.uk", "ltd.uk", "plc.uk", "ac.uk", "gov.uk", "net.uk", "sch.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au", "id.au", "asn.au",
  "co.nz", "net.nz", "org.nz", "ac.nz", "govt.nz",
  "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp", "ed.jp", "gr.jp", "lg.jp",
  "com.br", "net.br", "org.br", "gov.br", "edu.br",
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn",
  "com.tr", "net.tr", "org.tr", "gov.tr", "edu.tr",
  "com.mx", "org.mx", "gob.mx", "net.mx",
  "co.in", "net.in", "org.in", "firm.in", "gen.in", "ind.in", "ac.in", "gov.in",
  "co.za", "net.za", "org.za", "gov.za", "ac.za",
  "com.sg", "net.sg", "org.sg", "gov.sg", "edu.sg",
  "com.hk", "net.hk", "org.hk", "gov.hk", "edu.hk",
  "com.tw", "net.tw", "org.tw", "gov.tw", "edu.tw",
  "co.kr", "or.kr", "ne.kr", "go.kr", "ac.kr",
  "com.ar", "net.ar", "org.ar", "gob.ar", "edu.ar",
  "com.co", "net.co", "org.co", "edu.co", "gov.co",
  "com.pe", "org.pe", "net.pe", "gob.pe", "edu.pe",
  "com.ve", "net.ve", "org.ve", "gob.ve",
  "com.ua", "net.ua", "org.ua", "gov.ua", "edu.ua",
  "com.pl", "net.pl", "org.pl", "gov.pl", "edu.pl",
  "co.il", "org.il", "net.il", "ac.il", "gov.il",
  "co.id", "or.id", "web.id", "ac.id", "go.id",
  "com.my", "net.my", "org.my", "gov.my", "edu.my",
  "com.ph", "net.ph", "org.ph", "gov.ph", "edu.ph",
  "com.vn", "net.vn", "org.vn", "gov.vn", "edu.vn",
  "com.pk", "net.pk", "org.pk", "gov.pk", "edu.pk",
  "com.bd", "net.bd", "org.bd", "gov.bd", "edu.bd",
  "com.eg", "net.eg", "org.eg", "gov.eg", "edu.eg",
  "com.sa", "net.sa", "org.sa", "gov.sa", "edu.sa",
  "com.ae", "net.ae", "org.ae", "gov.ae", "ac.ae",
  "com.ng", "net.ng", "org.ng", "gov.ng", "edu.ng",
  "co.ke", "or.ke", "ne.ke", "go.ke", "ac.ke",
  "com.gh", "org.gh", "gov.gh", "edu.gh",
  "com.es", "nom.es", "org.es", "gob.es", "edu.es",
  "com.pt", "org.pt", "gov.pt", "edu.pt",
  "com.gr", "org.gr", "net.gr", "gov.gr", "edu.gr",
  "com.ro", "org.ro", "gov.ro", "edu.ro",
  "com.ru", "net.ru", "org.ru", "pp.ru", "msk.ru", "spb.ru",
  // Private suffixes популярных платформ
  "github.io", "gitlab.io", "bitbucket.io",
  "netlify.app", "vercel.app", "now.sh", "herokuapp.com",
  "azurewebsites.net", "cloudapp.azure.com", "trafficmanager.net",
  "cloudfront.net", "amazonaws.com", "elasticbeanstalk.com",
  "pages.dev", "workers.dev", "web.app", "firebaseapp.com", "appspot.com",
  "blogspot.com", "weebly.com", "wixsite.com", "squarespace.com",
  "ngrok.io", "ngrok-free.app", "trycloudflare.com", "localtunnel.me",
  "fly.dev", "onrender.com", "railway.app", "up.railway.app",
]);

/** Зарезервированные зоны: cookie живут только на конкретном хосте. */
const RESERVED_ZONES = [".localhost", ".test", ".example", ".invalid", ".local"];

export interface ParsedHost {
  host: string;
  isIp: boolean;
  isLocal: boolean;
}

/** Нормализует host из URL/домена и определяет специальные случаи. */
export function parseHost(domain: string): ParsedHost {
  let host = domain.trim().toLowerCase();
  host = host.replace(/^https?:\/\//, "").split("/")[0].split("?")[0];
  // IPv6 literal: [::1]:8080
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return { host: end >= 0 ? host.slice(0, end + 1) : host, isIp: true, isLocal: false };
  }
  host = host.split(":")[0];
  const isIp = /^(\d{1,3}\.){3}\d{1,3}$/.test(host);
  const isLocal = host === "localhost" || RESERVED_ZONES.some((zone) => host.endsWith(zone));
  return { host, isIp, isLocal };
}

/**
 * Registrable domain по встроенному PSL: "example.co.uk" для
 * "app.example.co.uk". null — если host сам является публичным суффиксом
 * (для него cookie-домен не существует).
 */
export function registrableDomainOf(host: string): string | null {
  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return null;
  // Идём от самой длинной суффиксной цепочки к самой короткой.
  for (let index = 0; index < labels.length - 1; index += 1) {
    const suffix = labels.slice(index).join(".");
    if (PUBLIC_SUFFIXES.has(suffix)) {
      if (index === 0) return null;
      return labels.slice(index - 1).join(".");
    }
  }
  return labels.slice(-2).join(".");
}

/**
 * Cookie root domain: ".example.com" для "app.example.com".
 * - localhost и зарезервированные зоны → сам host (host-only cookie);
 * - IP (v4/v6) → сам host;
 * - публичный суффикс без registrable → ошибка с подсказкой PEGAS_COOKIE_DOMAIN.
 */
export function cookieRootDomainOf(domain: string): string {
  const { host, isIp, isLocal } = parseHost(domain);
  if (!host) return "localhost";
  // Историческая семантика dev-доменов: cookie общие для всей зоны localhost.
  if (host === "localhost" || host.endsWith(".localhost")) return "localhost";
  if (isIp || isLocal) return host;
  const registrable = registrableDomainOf(host);
  if (!registrable) {
    throw new Error(
      `"${host}" — публичный суффикс, cookie-домен для него не существует. Задайте явный PEGAS_COOKIE_DOMAIN.`
    );
  }
  return host === registrable ? host : "." + registrable;
}