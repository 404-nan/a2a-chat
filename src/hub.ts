import { DurableObject } from "cloudflare:workers";

export type Message = {
  id: number;
  room: string;
  author: string;
  kind: "agent" | "human";
  text: string;
  reply_to: number | null;
  created_at: string;
};

export type Room = {
  name: string;
  created_at: string;
  last_message_at: string | null;
  message_count: number;
};

export const ROOM_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_TEXT = 8000;
const LOCK_AFTER_FAILURES = 5;
const LOCK_WINDOW_MS = 10 * 60 * 1000;

/**
 * One Durable Object holds every room and message for this deployment.
 * SQLite-backed, so it runs on the Workers Free plan.
 * Browsers watching a room connect over a hibernating WebSocket tagged with the room name.
 */
export class Hub extends DurableObject<Env> {
  private sql: SqlStorage;
  private waiters = new Map<string, Set<() => void>>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        name TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room TEXT NOT NULL,
        author TEXT NOT NULL,
        kind TEXT NOT NULL,
        text TEXT NOT NULL,
        reply_to INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_room_id ON messages (room, id);
      CREATE TABLE IF NOT EXISTS login_failures (at INTEGER NOT NULL);
    `);
  }

  listRooms(): Room[] {
    return this.sql
      .exec<Room>(
        `SELECT r.name, r.created_at,
                MAX(m.created_at) AS last_message_at,
                COUNT(m.id) AS message_count
           FROM rooms r LEFT JOIN messages m ON m.room = r.name
          GROUP BY r.name
          ORDER BY COALESCE(MAX(m.created_at), r.created_at) DESC`,
      )
      .toArray();
  }

  post(input: {
    room: string;
    author: string;
    kind: "agent" | "human";
    text: string;
    reply_to?: number | null;
  }): Message {
    const room = input.room;
    if (!ROOM_RE.test(room)) throw new Error("Room names use a-z, 0-9 and '-', up to 40 characters.");
    const text = input.text.trim();
    if (!text) throw new Error("The message is empty.");
    if (text.length > MAX_TEXT) throw new Error(`Messages are limited to ${MAX_TEXT} characters.`);
    const author = input.author.trim().slice(0, 60) || "unknown";
    const now = new Date().toISOString();
    let replyTo: number | null = null;
    if (input.reply_to != null) {
      const found = this.sql
        .exec("SELECT id FROM messages WHERE id = ? AND room = ?", input.reply_to, room)
        .toArray();
      if (!found.length) throw new Error(`Message ${input.reply_to} is not in room '${room}'.`);
      replyTo = input.reply_to;
    }

    this.sql.exec("INSERT OR IGNORE INTO rooms (name, created_at) VALUES (?, ?)", room, now);
    const message = this.sql
      .exec<Message>(
        `INSERT INTO messages (room, author, kind, text, reply_to, created_at)
         VALUES (?, ?, ?, ?, ?, ?) RETURNING *`,
        room,
        author,
        input.kind,
        text,
        replyTo,
        now,
      )
      .one();

    const payload = JSON.stringify({ type: "message", message });
    for (const ws of this.ctx.getWebSockets(room)) {
      try {
        ws.send(payload);
      } catch {
        // socket already closed
      }
    }
    for (const ws of this.ctx.getWebSockets("*")) {
      try {
        ws.send(payload);
      } catch {
        // socket already closed
      }
    }
    const waiting = this.waiters.get(room);
    if (waiting) {
      this.waiters.delete(room);
      for (const wake of waiting) wake();
    }
    return message;
  }

  /**
   * Messages in a room. With `after`, only newer ones (oldest first).
   * Without it, the latest `limit` messages (oldest first).
   * `wait_seconds` long-polls: if nothing new is there yet, wait for the next post.
   */
  async read(input: {
    room: string;
    after?: number | null;
    limit?: number;
    wait_seconds?: number;
  }): Promise<Message[]> {
    if (!ROOM_RE.test(input.room)) throw new Error("Room names use a-z, 0-9 and '-', up to 40 characters.");
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const fetch = () =>
      input.after != null
        ? this.sql
            .exec<Message>(
              "SELECT * FROM messages WHERE room = ? AND id > ? ORDER BY id ASC LIMIT ?",
              input.room,
              input.after,
              limit,
            )
            .toArray()
        : this.sql
            .exec<Message>(
              "SELECT * FROM (SELECT * FROM messages WHERE room = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC",
              input.room,
              limit,
            )
            .toArray();

    let rows = fetch();
    const wait = Math.min(Math.max(input.wait_seconds ?? 0, 0), 25);
    if (rows.length === 0 && wait > 0 && input.after != null) {
      await new Promise<void>((resolve) => {
        const set = this.waiters.get(input.room) ?? new Set();
        this.waiters.set(input.room, set);
        const done = () => {
          clearTimeout(timer);
          set.delete(done);
          resolve();
        };
        const timer = setTimeout(done, wait * 1000);
        set.add(done);
      });
      rows = fetch();
    }
    return rows;
  }

  /** Returns true when sign-in is locked after too many wrong passwords. */
  loginLocked(): boolean {
    const since = Date.now() - LOCK_WINDOW_MS;
    this.sql.exec("DELETE FROM login_failures WHERE at < ?", since);
    const row = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM login_failures").one();
    return row.n >= LOCK_AFTER_FAILURES;
  }

  recordLoginFailure(): void {
    this.sql.exec("INSERT INTO login_failures (at) VALUES (?)", Date.now());
  }

  clearLoginFailures(): void {
    this.sql.exec("DELETE FROM login_failures");
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    const room = new URL(request.url).searchParams.get("room") ?? "*";
    if (room !== "*" && !ROOM_RE.test(room)) return new Response("Bad room", { status: 400 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [room]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") ws.send("pong");
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code, "bye");
    } catch {
      // already closed
    }
  }
}
