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
export const FOREIGN_HOST = "Without a context, a page of another host may not connect, unless the server's allowedOrigins names it.";

/** Reads a header of the upgrade request, by its name in small letters. */
type Header = (name: string) => string | null | undefined;

/** `origin` in one spelling, its default port left out; null for one that names no host, as `null` does. */
function parsed(origin: string): { host: string; name: string; spelled: string } | null {
  try {
    const { protocol, host, hostname } = new URL(origin.trim());
    // All of these are the machine the browser runs on.
    const name = /^(.*\.)?localhost$|^127(\.\d+){3}$|^0\.0\.0\.0$|^\[::1?\]$/i.test(hostname) ? "localhost" : hostname.toLowerCase();
    return host ? { host, name, spelled: `${protocol}//${host}`.toLowerCase() } : null;
  } catch {
    return null;
  }
}

/**
 * Judges a WebSocket upgrade by its headers: what to tell one that a page of another origin makes with the user's
 * cookie, or with a password the browser keeps (a page can't set either, nor read or change any of these headers);
 * null for any other. CORS doesn't hold for WebSockets, so the page would read and write as the user. The server's own
 * origin is the host it was reached by, or by which a proxy says it was. Without a cookie nothing of the user's is at
 * stake, unless the server is `open`: it asks nobody who they are, so what keeps others out is that they can't reach it
 * (it runs on the user's own machine, or in their office), and the user's browser can, for any page. There only the
 * host counts, since the page of a development server comes from another port.
 */
export function foreignUpgrade(allowed: AllowedOrigins = [], open = false): (header: Header) => string | null {
  const listed = typeof allowed === "function" ? null : new Set(allowed.map(spelledOrThrow));
  return (header) => {
    const origin = header("origin");
    const brings = !!header("cookie") || /^\s*(basic|digest|negotiate|ntlm)\b/i.test(header("authorization") ?? "");
    if (!origin || !(brings || open)) return null;
    if (header("sec-fetch-site") === "same-origin") return null;
    if (typeof allowed === "function" && allows(allowed, origin)) return null;
    const from = parsed(origin);
    const says = brings ? FOREIGN_ORIGIN : FOREIGN_HOST;
    if (!from) return says;
    const scheme = from.spelled.slice(0, from.spelled.indexOf("//"));
    const isOwn = (host: string | null | undefined): boolean => {
      const own = host ? parsed(`${scheme}//${host.trim()}`) : null;
      return own !== null && (brings ? own.host === from.host : own.name === from.name);
    };
    return listed?.has(from.spelled) || [header("host"), ...(header("x-forwarded-host") ?? "").split(",")].some(isOwn) ? null : says;
  };
}

/**
 * What the server's own function says of an origin. It is asked about whatever the client wrote there, `null` and
 * plain nonsense too, in a handler where what it throws would end the process; and a promise would pass for a yes.
 */
function allows(allowed: (origin: string) => boolean, origin: string): boolean {
  try {
    return allowed(origin) === true;
  } catch {
    return false;
  }
}

function spelledOrThrow(origin: string): string {
  const spelled = parsed(origin)?.spelled;
  if (spelled) return spelled;
  throw new Error(`allowedOrigins: ${JSON.stringify(origin)} is no origin, such as "https://app.example.com" (a function can allow any).`);
}
