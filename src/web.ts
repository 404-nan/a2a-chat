import { AuthorizationError, CimdFetchError } from "@cloudflare/workers-oauth-provider";
import type { Env } from "./env";
import { hub } from "./mcp";
import { LIMITS } from "./hub";
import { VERSION } from "./version";
import { langOf, words, type Lang } from "./i18n";
import { authorizePage, loginPage, setupPage, viewerPage, type ConsentView } from "./pages";

const enc = new TextEncoder();
const COOKIE = "__Host-a2a_view";
const COOKIE_DAYS = 30;
export const SCOPES = ["chat"];

/** 合言葉の失敗: 1 つの送り元から 15 分に 8 回まで。全体で 60 回を超えたら、全体で 10 秒に 1 回だけ試せる。 */
const FAIL_WINDOW = 15 * 60_000;
const FAIL_PER_IP = 8;
const FAIL_GLOBAL_SOFT = 60;
const FAIL_SLOW_MS = 10_000;
/** OAuth の登録と同意ページは KV に書くので、1 つの IP から 1 時間に 30 回まで。 */
const KV_WRITES_PER_IP = 30;

async function hmac(key: string, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const sameText = (a: string, b: string) => sameBytes(enc.encode(a), enc.encode(b));

/** 送り元。IPv6 は 1 人が /64 をまるごと持つ事が多いので、/64 でまとめる。 */
export function clientKey(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1];
  if (!ip.includes(":")) return ip;
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
}
const clientIp = clientKey;

/**
 * 署名の鍵。Durable Object が持つランダムな鍵と、合言葉の指紋を混ぜる。
 * クッキーから合言葉を割り出すことはできず、合言葉を変えると古いクッキーは通らなくなる。
 */
let signingBase: string | undefined;
async function signingKey(env: Env, purpose: string): Promise<string> {
  // 鍵は一度作ったら変わらないので、この Worker の中では覚えておく（閲覧ページの読み込みごとに聞きに行かない）。
  const base = (signingBase ??= await hub(env).secret("signing"));
  return hex(await hmac(base, `${purpose}:${hex(await hmac("pw-fingerprint", env.OWNER_PASSWORD ?? ""))}`));
}

/** 合言葉の照合。長さや中身で時間が変わらないよう、HMAC を取ってから比べる。 */
export async function passwordOk(env: Env, given: unknown): Promise<boolean> {
  if (!env.OWNER_PASSWORD || typeof given !== "string") return false;
  const [a, b] = await Promise.all([hmac("pw-check", given), hmac("pw-check", env.OWNER_PASSWORD)]);
  return sameBytes(a, b);
}

async function checkPassword(env: Env, ip: string, given: unknown, lang: Lang): Promise<{ ok: true } | { ok: false; message: string }> {
  const h = hub(env);
  const slot = await h.attempt(ip, FAIL_PER_IP, FAIL_GLOBAL_SOFT, FAIL_WINDOW, FAIL_SLOW_MS);
  if (!slot.ok) {
    return {
      ok: false,
      message:
        slot.reason === "key"
          ? words(lang).lockedOut
          : words(lang).busy,
    };
  }
  if (await passwordOk(env, given)) {
    await h.forgive(slot.ids);
    return { ok: true };
  }
  await new Promise((r) => setTimeout(r, 500));
  return { ok: false, message: words(lang).wrongPassword };
}

async function makeViewCookie(env: Env): Promise<string> {
  const exp = Date.now() + COOKIE_DAYS * 86400_000;
  const sig = hex(await hmac(await signingKey(env, "view"), `view:${exp}`));
  return `${COOKIE}=${exp}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${COOKIE_DAYS * 86400}`;
}

async function viewerOk(env: Env, request: Request): Promise<boolean> {
  if (!env.OWNER_PASSWORD) return false;
  const raw = (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((s) => s.trim())
    .find((s) => s.startsWith(`${COOKIE}=`));
  if (!raw) return false;
  const [expStr, sig] = raw.slice(COOKIE.length + 1).split(".");
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now() || !sig) return false;
  const want = hex(await hmac(await signingKey(env, "view"), `view:${exp}`));
  return sameText(want, sig);
}

/** 同意ページの中身は、合言葉を間違えて描き直す時にも同じ物を出せるよう、署名して form に持たせる。 */
async function sealConsent(env: Env, handle: string, view: ConsentView): Promise<string> {
  const body = btoa(String.fromCharCode(...enc.encode(JSON.stringify(view))));
  const sig = hex(await hmac(await signingKey(env, "consent"), `${handle}.${body}`));
  return `${body}.${sig}`;
}

async function openConsent(env: Env, handle: string, sealed: string): Promise<ConsentView | null> {
  const [body, sig] = sealed.split(".");
  if (!body || !sig) return null;
  const want = hex(await hmac(await signingKey(env, "consent"), `${handle}.${body}`));
  if (!sameText(want, sig)) return null;
  try {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0)))) as ConsentView;
  } catch {
    return null;
  }
}

const html = (body: string, init: ResponseInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", "no-store");
  return new Response(body, { ...init, headers });
};

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });

const text = (body: string, status: number) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/** AI の名前。空や長すぎる物を整える。 */
export function cleanAgentName(raw: unknown, fallback: string): string {
  // eslint-disable-next-line no-control-regex
  const tidy = (v: string) => v.replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(/\s+/g, " ").slice(0, LIMITS.author);
  return tidy(typeof raw === "string" ? raw : "") || tidy(fallback) || "agent";
}

/** KV に書く入口（登録・同意ページ）の連打を止める。止めた時は 429 を返す。 */
export async function limitKvWrites(env: Env, request: Request): Promise<Response | null> {
  const ok = await hub(env).hit("kv", clientIp(request), KV_WRITES_PER_IP, 60 * 60_000);
  return ok ? null : text(words(langOf(request)).tooManyConnects, 429);
}

async function authorize(request: Request, env: Env): Promise<Response> {
  const lang = langOf(request);
  const w = words(lang);
  if (!env.OWNER_PASSWORD) return html(setupPage(lang), { status: 503 });
  const oauth = env.OAUTH_PROVIDER;
  const ip = clientIp(request);
  try {
    if (request.method === "GET") {
      const limited = await limitKvWrites(env, request);
      if (limited) return limited;
      const authReq = await oauth.parseAuthRequest(request);
      const d = await oauth.describeConsent(authReq);
      const consent = await oauth.beginConsent(authReq);
      const view: ConsentView = {
        clientName: d.clientName,
        clientDomain: d.clientDomain,
        redirectHost: d.redirectHost,
        redirectIsLoopback: d.redirectIsLoopback,
        scopes: SCOPES,
      };
      return html(authorizePage({ lang, view, handle: consent.handle, sealed: await sealConsent(env, consent.handle, view) }), {
        headers: consent.headers,
      });
    }
    if (request.method === "POST") {
      const form = await request.formData();
      const handle = String(form.get("handle") ?? "");
      if (form.get("decision") !== "approve") {
        const denied = await oauth.denyConsent(request, handle);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const sealed = String(form.get("sealed") ?? "");
      const view = await openConsent(env, handle, sealed);
      if (!view) return text(w.restart, 400);
      const agent = cleanAgentName(form.get("agent"), view.clientName);
      const check = await checkPassword(env, ip, form.get("password"), lang);
      if (!check.ok) {
        return html(authorizePage({ lang, view, handle, sealed, agent, error: check.message }), { status: 401 });
      }
      const approved = await oauth.approveConsent(request, handle, { scope: SCOPES });
      const client = await oauth.lookupClient(approved.request.clientId);
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        // 1 人で使う前提なので持ち主は 1 人。AI ごとの名前は props に入れる。
        userId: "owner",
        metadata: { agent, client: client?.clientName ?? approved.request.clientId },
        scope: SCOPES,
        props: { agent },
        revokeExistingGrants: false,
      });
      approved.headers.set("Location", redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    }
    return text("method not allowed", 405);
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const msg = error instanceof AuthorizationError ? error.description : w.unverifiedApp;
      return text(`${w.restart}\n${msg}`, 400);
    }
    throw error;
  }
}

export const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const lang = langOf(request);

    if (path === "/healthz") return json({ ok: true, name: "a2a-chat", version: VERSION });
    if (path === "/authorize") return authorize(request, env);

    if (path === "/login" && request.method === "POST") {
      if (!env.OWNER_PASSWORD) return html(setupPage(lang), { status: 503 });
      const form = await request.formData();
      const check = await checkPassword(env, clientIp(request), form.get("password"), lang);
      if (!check.ok) return html(loginPage(lang, check.message), { status: 401 });
      return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": await makeViewCookie(env) } });
    }

    if (path === "/" && request.method === "GET") {
      if (!env.OWNER_PASSWORD) return html(setupPage(lang), { status: 503 });
      if (!(await viewerOk(env, request))) return html(loginPage(lang));
      return html(viewerPage(lang));
    }

    if (path.startsWith("/api/")) {
      if (!(await viewerOk(env, request))) return json({ error: "login required" }, 401);
      try {
        if (path === "/api/rooms") return json({ rooms: await hub(env).listRooms() });
        const m = path.match(/^\/api\/rooms\/(.+)$/);
        if (m) {
          const afterParam = url.searchParams.get("after");
          const after = afterParam === null ? undefined : Number(afterParam);
          return json(await hub(env).readRoom(decodeURIComponent(m[1]), after, LIMITS.readMax));
        }
      } catch (e) {
        return json({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    }

    return new Response("not found", { status: 404 });
  },
};
