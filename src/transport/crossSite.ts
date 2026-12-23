/**
 * Whether a request may use what the browser adds to it on its own: the user's cookie, a password it keeps for
 * the server. Any page the user has open can make the browser send one, so that is no proof the page may.
 */

/**
 * Whether a content type is JSON. Of a request with any other, or with none, a browser doesn't ask the server
 * first (CORS) when a page of another origin sends it. (A header given twice arrives as one, joined by a comma.)
 */
export function isJson(contentType: string | null | undefined): boolean {
  return /^\s*application\/([\w!#$&^.-]+\+)?json\s*(;|,|$)/i.test(contentType ?? "");
}

export const NOT_JSON = { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send the request with the header content-type: application/json." };

/** The origins whose pages may connect with the user's cookie: a list (`https://app.example.com`), or a function that judges one. */
export type AllowedOrigins = readonly string[] | ((origin: string) => boolean);

/** What a page that may not is told. (A WebSocket's close reason holds 123 bytes.) */
export const FOREIGN_ORIGIN = "A page of this origin may not connect with a cookie, unless the server's allowedOrigins names it.";

/** `origin` in one spelling, its default port left out; null for one that names no host, as `null` does. */
function parsed(origin: string): { host: string; spelled: string } | null {
  try {
    const { protocol, host } = new URL(origin.trim());
    return host ? { host, spelled: `${protocol}//${host}`.toLowerCase() } : null;
  } catch {
    return null;
  }
}

/**
 * Judges a WebSocket upgrade by its headers: true for one a page of another origin makes with the user's cookie,
 * or with a password the browser keeps (a page can't set either, nor read or change any of these headers). CORS
 * doesn't hold for WebSockets, so the page would read and write as the user. The server's own origin is the host
 * it was reached by, or by which a proxy says it was. Without a cookie nothing of the user's is at stake.
 */
export function foreignUpgrade(allowed: AllowedOrigins = []): (header: (name: string) => string | null | undefined) => boolean {
  const listed = typeof allowed === "function" ? null : new Set(allowed.map(spelledOrThrow));
  return (header) => {
    const origin = header("origin");
    if (!origin || !(header("cookie") || /^\s*(basic|digest|negotiate|ntlm)\b/i.test(header("authorization") ?? ""))) return false;
    if (header("sec-fetch-site") === "same-origin") return false;
    if (typeof allowed === "function" && allowed(origin)) return false;
    const from = parsed(origin);
    if (!from) return true;
    const scheme = from.spelled.slice(0, from.spelled.indexOf("//"));
    const own = [header("host"), ...(header("x-forwarded-host") ?? "").split(",")];
    return !(listed?.has(from.spelled) || own.some((host) => host && parsed(`${scheme}//${host.trim()}`)?.host === from.host));
  };
}

function spelledOrThrow(origin: string): string {
  const spelled = parsed(origin)?.spelled;
  if (spelled) return spelled;
  throw new Error(`allowedOrigins: ${JSON.stringify(origin)} is no origin, such as "https://app.example.com" (a function can allow any).`);
}
