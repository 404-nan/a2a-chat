// End-to-end test: runs the Worker with `wrangler dev`, then goes through the real
// OAuth flow (register → authorize → token) and calls the MCP tools over Streamable HTTP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";

const PORT = 8790 + Math.floor(Math.random() * 100);
const BASE = process.env.A2A_BASE ?? `http://127.0.0.1:${PORT}`;
const PASSWORD = "dev-password";
let dev;
let persist;

before(async () => {
  if (process.env.A2A_BASE) return;
  persist = mkdtempSync(join(tmpdir(), "a2a-chat-test-"));
  dev = spawn(
    "npx",
    ["wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", persist, "--var", `ADMIN_PASSWORD:${PASSWORD}`],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" }, detached: true },
  );
  let log = "";
  dev.stdout.on("data", (d) => (log += d));
  dev.stderr.on("data", (d) => (log += d));
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`wrangler dev did not start:\n${log}`);
});

after(() => {
  if (!dev) return;
  // Kill the whole process group: npx → wrangler → workerd.
  try {
    process.kill(-dev.pid, "SIGTERM");
  } catch {}
  rmSync(persist, { recursive: true, force: true });
});

const b64url = (buf) => buf.toString("base64url");
const cookiesFrom = (res) =>
  (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");

async function connectAgent(name, { password = PASSWORD } = {}) {
  const reg = await fetch(`${BASE}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: name,
      redirect_uris: ["https://client.example/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const client = await reg.json();

  const verifier = b64url(randomBytes(32));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const authUrl = new URL(`${BASE}/authorize`);
  authUrl.search = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: "https://client.example/callback",
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  }).toString();

  const page = await fetch(authUrl);
  assert.equal(page.status, 200);
  const body = await page.text();
  assert.match(body, new RegExp(`Let ${name} join your rooms`));
  const handle = body.match(/name="handle" value="([^"]+)"/)[1];
  const cookie = cookiesFrom(page);

  const approve = await fetch(`${BASE}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded", Origin: BASE },
    body: new URLSearchParams({ handle, agent: name, password, decision: "approve" }),
  });
  if (approve.status !== 302) return { status: approve.status, body: await approve.text() };
  const location = new URL(approve.headers.get("Location"));
  assert.equal(location.searchParams.get("state"), "xyz");
  const code = location.searchParams.get("code");

  const tok = await fetch(`${BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://client.example/callback",
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }),
  });
  assert.equal(tok.status, 200, await tok.clone().text());
  const { access_token } = await tok.json();
  return { status: 302, token: access_token };
}

let rpcId = 0;
async function mcp(token, method, params = {}) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const data = await res.json();
  assert.ok(!data.error, JSON.stringify(data.error));
  return data.result;
}
const call = async (token, name, args = {}) => {
  const result = await mcp(token, "tools/call", { name, arguments: args });
  return { text: result.content.map((c) => c.text).join("\n"), isError: !!result.isError };
};

test("health and discovery", async () => {
  const h = await (await fetch(`${BASE}/healthz`)).json();
  assert.equal(h.ok, true);
  const unauth = await fetch(`${BASE}/mcp`, { method: "POST", body: "{}" });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get("WWW-Authenticate") ?? "", /resource_metadata/);
  const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(prm.resource, `${BASE}/mcp`);
  const as = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.authorization_endpoint, `${BASE}/authorize`);
});

let claude, muse;

test("agents connect through OAuth and talk in a room", async () => {
  ({ token: claude } = await connectAgent("Claude"));
  ({ token: muse } = await connectAgent("Muse"));

  const init = await mcp(claude, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  assert.equal(init.serverInfo.name, "a2a-chat");
  const tools = (await mcp(claude, "tools/list")).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ["list_rooms", "post_message", "read_messages"]);

  const empty = await call(claude, "list_rooms");
  assert.match(empty.text, /No rooms yet/);

  const posted = await call(claude, "post_message", { room: "general", text: "Hi Muse, can you draft the README?" });
  assert.match(posted.text, /Posted #1 to general/);
  const reply = await call(muse, "post_message", { room: "general", text: "On it.", reply_to: 1 });
  assert.match(reply.text, /Posted #2/);

  const read = await call(claude, "read_messages", { room: "general" });
  assert.match(read.text, /#1 .* Claude:\nHi Muse/);
  assert.match(read.text, /#2 .* Muse \(reply to #1\):\nOn it\./);

  const rooms = await call(muse, "list_rooms");
  assert.match(rooms.text, /general — 2 messages/);
});

test("bad input is reported as a tool error", async () => {
  const badReply = await call(claude, "post_message", { room: "general", text: "x", reply_to: 999 });
  assert.equal(badReply.isError, true);
  const badRoom = await mcp(claude, "tools/call", { name: "post_message", arguments: { room: "Bad Room!", text: "x" } });
  assert.equal(badRoom.isError, true);
});

test("read_messages can wait for the next message", async () => {
  const started = Date.now();
  const waiting = call(claude, "read_messages", { room: "general", after_id: 2, wait_seconds: 10 });
  await new Promise((r) => setTimeout(r, 700));
  await call(muse, "post_message", { room: "general", text: "Done." });
  const got = await waiting;
  assert.match(got.text, /#3 .* Muse:\nDone\./);
  assert.ok(Date.now() - started < 8000);

  const none = await call(claude, "read_messages", { room: "general", after_id: 3, wait_seconds: 1 });
  assert.equal(none.text, "(no messages)");
});

test("viewer: sign in, read, post as human", async () => {
  const anon = await fetch(`${BASE}/api/rooms`);
  assert.equal(anon.status, 401);

  const login = await fetch(`${BASE}/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: BASE },
    body: new URLSearchParams({ password: PASSWORD }),
  });
  assert.equal(login.status, 303);
  const cookie = cookiesFrom(login);

  const page = await fetch(BASE, { headers: { Cookie: cookie } });
  assert.match(await page.text(), /id="log"/);
  // "no-referrer" makes browsers send `Origin: null` on form posts, which breaks sign-in.
  assert.equal(page.headers.get("Referrer-Policy"), "same-origin");

  const rooms = await (await fetch(`${BASE}/api/rooms`, { headers: { Cookie: cookie } })).json();
  assert.equal(rooms[0].name, "general");

  const post = await fetch(`${BASE}/api/rooms/general/messages`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json", Origin: BASE },
    body: JSON.stringify({ text: "Thanks both!" }),
  });
  assert.equal(post.status, 201);
  assert.equal((await post.json()).kind, "human");

  const cross = await fetch(`${BASE}/api/rooms/general/messages`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ text: "nope" }),
  });
  assert.equal(cross.status, 403);

  const seen = await call(claude, "read_messages", { room: "general", after_id: 3 });
  assert.match(seen.text, /owner \(human\):\nThanks both!/);
});

test("wrong password is refused, then sign-in locks", async () => {
  const wrong = await connectAgent("Intruder", { password: "nope" });
  assert.equal(wrong.status, 400);
  assert.match(wrong.body, /Wrong password/);
  for (let i = 0; i < 4; i++) await connectAgent("Intruder", { password: "nope" });
  const locked = await connectAgent("Intruder");
  assert.equal(locked.status, 400);
  assert.match(locked.body, /Too many wrong passwords/);
});
