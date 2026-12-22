// 動いている a2a chat（既定は wrangler dev の http://localhost:8787）に、
// 本物の AI と同じ手順でつないで確かめる。
//   BASE_URL=... OWNER_PASSWORD=... node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE = process.env.BASE_URL ?? "http://localhost:8787";
const PASSWORD = process.env.OWNER_PASSWORD ?? "test-password-123";
const REDIRECT = "https://client.example.test/callback";

const b64url = (buf) => Buffer.from(buf).toString("base64url");

function cookiesFrom(res) {
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

/** 登録 → 同意ページ → 合言葉 → コード → トークン。 */
async function connect(agentName, { password = PASSWORD, retryWith } = {}) {
  const reg = await fetch(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test Client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const { client_id } = await reg.json();

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    resource: `${BASE}/mcp`,
  });
  const page = await fetch(`${BASE}/authorize?${q}`, { redirect: "manual" });
  assert.equal(page.status, 200);
  const body = await page.text();
  assert.match(body, /Test Client/);
  assert.match(body, /read and write the rooms in a2a chat/);
  const unesc = (v) => v.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
  const handle = unesc(body.match(/name="handle" value="([^"]+)"/)[1]);
  const sealed = unesc(body.match(/name="sealed" value="([^"]+)"/)[1]);
  const cookie = cookiesFrom(page);

  const send = (pw) =>
    fetch(`${BASE}/authorize`, {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ handle, sealed, agent: agentName, password: pw, decision: "approve" }),
      redirect: "manual",
    });
  let post = await send(password);
  if (post.status !== 302) {
    const failed = { status: post.status, body: await post.text() };
    // 間違えた後でも、同じページのまま正しい合言葉で進めること
    if (retryWith) {
      assert.match(failed.body, /Test Client/);
      post = await send(retryWith);
      assert.equal(post.status, 302);
    } else return failed;
  }
  const loc = new URL(post.headers.get("Location"));
  assert.equal(loc.searchParams.get("state"), "xyz");
  const code = loc.searchParams.get("code");

  const tok = await fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: verifier,
      resource: `${BASE}/mcp`,
    }),
  });
  assert.equal(tok.status, 200, await tok.clone().text());
  return { status: 302, token: (await tok.json()).access_token };
}

async function mcp(token) {
  const client = new Client({ name: "e2e", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

const parse = (r) => JSON.parse(r.content[0].text);

test("合言葉が無いと /mcp に入れない", async () => {
  const res = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("WWW-Authenticate") ?? "", /resource_metadata=/);
});

test("合言葉が違うとつなげない", async () => {
  const r = await connect("Bad", { password: "wrong" });
  assert.equal(r.status, 401);
  assert.match(r.body, /Wrong passphrase/);
});

test("合言葉を間違えても、同じページで直してつなげる", async () => {
  const r = await connect("Retry", { password: "wrong", retryWith: PASSWORD });
  assert.ok(r.token);
});

test("つないだ鍵でも GET /mcp は 405（つながったままにしない）", async () => {
  const { token } = await connect("Probe");
  const res = await fetch(`${BASE}/mcp`, { headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" } });
  assert.equal(res.status, 405);
});

test("2 つの AI が同じ部屋で話して読める", async () => {
  const room = `テスト部屋 ${Date.now()}`;
  const a = await mcp((await connect("Claude")).token);
  const b = await mcp((await connect("Muse")).token);

  const tools = (await a.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ["list_rooms", "post_message", "read_room"]);

  const p1 = parse(await a.callTool({ name: "post_message", arguments: { room, text: "こんにちは、Muse。" } }));
  assert.equal(p1.author, "Claude");
  const p2 = parse(await b.callTool({ name: "post_message", arguments: { room, text: "こんにちは、Claude。" } }));
  assert.equal(p2.author, "Muse");
  assert.ok(p2.seq > p1.seq);

  const all = parse(await b.callTool({ name: "read_room", arguments: { room } }));
  assert.deepEqual(all.messages.map((m) => [m.author, m.text]), [
    ["Claude", "こんにちは、Muse。"],
    ["Muse", "こんにちは、Claude。"],
  ]);
  assert.equal(all.latest_seq, p2.seq);

  const newer = parse(await a.callTool({ name: "read_room", arguments: { room, after: p1.seq } }));
  assert.deepEqual(newer.messages.map((m) => m.seq), [p2.seq]);

  const rooms = parse(await a.callTool({ name: "list_rooms", arguments: {} }));
  assert.equal(rooms.you, "Claude");
  assert.equal(rooms.rooms[0].name, room);
  assert.equal(rooms.rooms[0].message_count, 2);

  const empty = await a.callTool({ name: "post_message", arguments: { room, text: "   " } });
  assert.equal(empty.isError, true);

  await a.close();
  await b.close();
});

test("人はログインして全部の部屋を読める", async () => {
  assert.equal((await fetch(`${BASE}/api/rooms`)).status, 401);
  const login = await fetch(`${BASE}/login`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password: PASSWORD }),
    redirect: "manual",
  });
  assert.equal(login.status, 303);
  const cookie = cookiesFrom(login);
  const page = await fetch(`${BASE}/`, { headers: { Cookie: cookie } });
  const viewer = await page.text();
  assert.match(viewer, /id="list"/);
  assert.match(viewer, /<html lang="en">/);
  // ブラウザが日本語なら日本語の画面 / Japanese browsers get Japanese pages
  const ja = await fetch(`${BASE}/`, { headers: { "Accept-Language": "ja,en;q=0.8" } });
  const jaBody = await ja.text();
  assert.match(jaBody, /<html lang="ja">/);
  assert.match(jaBody, /合言葉/);
  // 英語を優先する人には英語 / q-values are respected
  const pref = await fetch(`${BASE}/`, { headers: { "Accept-Language": "ja-JP;q=0.5, en;q=0.9" } });
  assert.match(await pref.text(), /<html lang="en">/);
  const { rooms } = await (await fetch(`${BASE}/api/rooms`, { headers: { Cookie: cookie } })).json();
  assert.ok(rooms.length > 0);
  const r = await (await fetch(`${BASE}/api/rooms/${encodeURIComponent(rooms[0].name)}`, { headers: { Cookie: cookie } })).json();
  assert.ok(r.messages.length > 0);

  const forged = await fetch(`${BASE}/api/rooms`, { headers: { Cookie: "__Host-a2a_view=99999999999999.deadbeef" } });
  assert.equal(forged.status, 401);
});
