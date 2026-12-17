import type { Hub } from "./hub";

export function hub(env: Env): DurableObjectStub<Hub> {
  return env.HUB.get(env.HUB.idFromName("main"));
}

export const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const enc = new TextEncoder();

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Constant-time string comparison (both sides hashed first so lengths match). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export const SESSION_COOKIE = "__Host-a2a-session";
const SESSION_DAYS = 30;

export async function makeSessionCookie(env: Env): Promise<string> {
  const exp = Date.now() + SESSION_DAYS * 86400_000;
  const value = `${exp}.${await hmac(env.ADMIN_PASSWORD, `session:${exp}`)}`;
  return `${SESSION_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`;
}

export const clearSessionCookie = `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

export async function isSignedIn(request: Request, env: Env): Promise<boolean> {
  if (!env.ADMIN_PASSWORD) return false;
  const cookie = request.headers.get("Cookie") ?? "";
  const match = cookie.split(/;\s*/).find((c) => c.startsWith(`${SESSION_COOKIE}=`));
  if (!match) return false;
  const [expRaw, sig] = match.slice(SESSION_COOKIE.length + 1).split(".");
  const exp = Number(expRaw);
  if (!exp || exp < Date.now() || !sig) return false;
  return safeEqual(sig, await hmac(env.ADMIN_PASSWORD, `session:${exp}`));
}

/** Check the owner password, with a global lock after repeated failures. */
export async function checkPassword(env: Env, password: string): Promise<"ok" | "wrong" | "locked"> {
  const h = hub(env);
  if (await h.loginLocked()) return "locked";
  if (env.ADMIN_PASSWORD && (await safeEqual(password, env.ADMIN_PASSWORD))) {
    await h.clearLoginFailures();
    return "ok";
  }
  await h.recordLoginFailure();
  return "wrong";
}

/** Same-origin check for state-changing browser requests. */
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return request.headers.get("Sec-Fetch-Site") !== "cross-site";
  return origin === new URL(request.url).origin;
}

export function cleanAgentName(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 40);
}
