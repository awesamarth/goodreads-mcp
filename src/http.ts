/** HTTP to goodreads.com with the saved session. Serialised and spaced out, like one person browsing. */
import { freshWafToken, sleep } from "./browsers";
import * as session from "./session";

export const ORIGIN = "https://www.goodreads.com";
const MIN_GAP_MS = Number(process.env.GOODREADS_MIN_GAP_MS ?? 300);

export type ErrorCode = "not_signed_in" | "waf" | "not_found" | "forbidden" | "rate_limited" | "upstream" | "bad_request";
const STATUS: Record<ErrorCode, number> = {
  not_signed_in: 401,
  waf: 503,
  not_found: 404,
  forbidden: 403,
  rate_limited: 429,
  upstream: 502,
  bad_request: 400,
};

export class GoodreadsError extends Error {
  status: number;
  constructor(
    message: string,
    public code: ErrorCode,
  ) {
    super(message);
    this.status = STATUS[code];
  }
}

let queue: Promise<unknown> = Promise.resolve();
let last = 0;
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(async () => {
    const wait = last + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      return await fn();
    } finally {
      last = Date.now();
    }
  });
  queue = run.catch(() => {});
  return run;
}

export type RequestOptions = {
  method?: "GET" | "POST";
  form?: Record<string, string>;
  json?: unknown;
  headers?: Record<string, string>;
  /** Send as an XHR (Rails UJS); some endpoints want it, some break with it. */
  xhr?: boolean;
  /** Don't send the Goodreads cookies (GraphQL host). */
  anonymous?: boolean;
  /** Send the aws-waf-token as x-aws-waf-token (cross-origin GraphQL). */
  wafHeader?: boolean;
  /** Treat a redirect to the sign-in page as an error (default true). */
  requireAuth?: boolean;
};

export type Res = { status: number; url: string; text: string; headers: Headers };

let refreshing: Promise<boolean> | null = null;
let lastRefresh = 0;
/** Mint a fresh aws-waf-token with a throwaway headless browser (at most every 20s). */
export function refreshWaf(): Promise<boolean> {
  if (refreshing) return refreshing;
  if (Date.now() - lastRefresh < 20_000) return Promise.resolve(false);
  refreshing = (async () => {
    try {
      const token = await freshWafToken();
      if (!token) return false;
      session.setCookie("aws-waf-token", token, Date.now() / 1000 + 4 * 86400);
      return true;
    } finally {
      lastRefresh = Date.now();
      refreshing = null;
    }
  })();
  return refreshing;
}

/** Like requestOnce, but when Goodreads' bot check answers, get a fresh token and retry once. */
export async function request(urlOrPath: string, o: RequestOptions = {}): Promise<Res> {
  try {
    return await requestOnce(urlOrPath, o);
  } catch (e) {
    if (!(e instanceof GoodreadsError) || e.code !== "waf" || !(await refreshWaf())) throw e;
    return requestOnce(urlOrPath, o);
  }
}

function requestOnce(urlOrPath: string, o: RequestOptions = {}): Promise<Res> {
  if (!o.anonymous && !session.hasSession())
    throw new GoodreadsError("Not signed in to Goodreads. Call the login tool.", "not_signed_in");
  return exclusive(async () => {
    const url = urlOrPath.startsWith("http") ? urlOrPath : ORIGIN + urlOrPath;
    const headers: Record<string, string> = {
      "user-agent": session.userAgent(),
      "accept-language": "en-US,en;q=0.9",
      accept: o.xhr ? "application/json, text/javascript, */*; q=0.01" : "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      ...o.headers,
    };
    if (!o.anonymous) headers.cookie = session.cookieHeader();
    if (o.wafHeader) {
      const tok = session.cookie("aws-waf-token");
      if (tok) headers["x-aws-waf-token"] = tok;
    }
    let body: string | undefined;
    if (o.form) {
      headers["content-type"] = "application/x-www-form-urlencoded; charset=UTF-8";
      body = new URLSearchParams(o.form).toString();
    } else if (o.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(o.json);
    }
    if (o.method === "POST" && !o.anonymous) {
      headers.origin = ORIGIN;
      headers.referer = `${ORIGIN}/`;
    }
    if (o.xhr) headers["x-requested-with"] = "XMLHttpRequest";

    let delay = 1000;
    for (let attempt = 0; ; attempt++) {
      const { res, finalUrl } = await follow(url, { method: o.method ?? "GET", headers, body }, !o.anonymous);
      if ((res.status === 429 || res.status === 503) && attempt < 3) {
        await sleep(delay + Math.random() * 500);
        delay *= 2;
        continue;
      }
      const text = await res.text();
      if (o.anonymous && /WAFForbiddenException/.test(text.slice(0, 300)))
        throw new GoodreadsError("Goodreads' bot check blocked the request. Retry in a few minutes.", "waf");
      check(res, finalUrl, text, urlOrPath, o);
      return { status: res.status, url: finalUrl, text, headers: res.headers };
    }
  });
}

/**
 * Follow redirects by hand so cookies set along the way are sent on the next hop
 * (Node's fetch doesn't, and Goodreads then redirects in a loop).
 */
async function follow(url: string, init: { method: string; headers: Record<string, string>; body?: string }, withCookies: boolean) {
  // Keep cookies, custom headers and replayable request bodies on their intended origin.
  const allowedOrigin = withCookies ? ORIGIN : new URL(url).origin;
  let { method, body } = init;
  for (let hop = 0; hop < 10; hop++) {
    if (new URL(url).origin !== allowedOrigin)
      throw new GoodreadsError("Refusing a cross-origin request", "forbidden");
    const headers = { ...init.headers };
    if (withCookies) headers.cookie = session.cookieHeader();
    else delete headers.cookie;
    const res = await fetch(url, { method, headers, body, redirect: "manual" });
    if (withCookies) session.absorb(res);
    const loc = res.headers.get("location");
    if (res.status < 300 || res.status >= 400 || !loc) return { res, finalUrl: url };
    await res.body?.cancel();
    url = new URL(loc, url).toString();
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      delete init.headers["content-type"];
    }
  }
  throw new GoodreadsError("Goodreads redirected too many times", "upstream");
}

function check(res: Response, url: string, text: string, path: string, o: RequestOptions) {
  if (res.status === 202 && (res.headers.get("x-amzn-waf-action") || !text.trim()))
    throw new GoodreadsError(`Goodreads put a bot check on ${path.split("?")[0]}. Retry in a few minutes.`, "waf");
  if (res.status === 429) throw new GoodreadsError("Goodreads is rate limiting; slow down", "rate_limited");
  if (o.requireAuth !== false && new URL(url).origin === ORIGIN) {
    const p = new URL(url).pathname;
    if (p.startsWith("/user/sign_in") || p.startsWith("/ap/signin") || p.startsWith("/user/new"))
      throw new GoodreadsError("The Goodreads login has expired. Call the login tool.", "not_signed_in");
  }
  if (res.status === 404) throw new GoodreadsError(`Not found: ${path.split("?")[0]}`, "not_found");
  if (res.status === 403) throw new GoodreadsError(`Goodreads refused ${path.split("?")[0]} (private?)`, "forbidden");
  if (res.status >= 400) throw new GoodreadsError(`Goodreads returned HTTP ${res.status} for ${path.split("?")[0]}`, "upstream");
}
