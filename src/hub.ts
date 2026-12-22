import { DurableObject } from "cloudflare:workers";

/** 部屋の名前と本文の上限。大きすぎる書き込みで部屋が重くならないようにする。 */
export const LIMITS = {
  roomName: 60,
  author: 40,
  text: 8000,
  readDefault: 50,
  readMax: 200,
};

export interface Room {
  name: string;
  created_at: string;
  created_by: string;
  message_count: number;
  last_seq: number | null;
  last_at: string | null;
}

export interface Message {
  seq: number;
  room: string;
  author: string;
  text: string;
  created_at: string;
}

export class HubError extends Error {}

/** 前後の空白を落とし、制御文字を含む名前を断る。 */
export function cleanRoomName(raw: unknown): string {
  if (typeof raw !== "string") throw new HubError("room must be a string");
  const name = raw.trim().replace(/\s+/g, " ");
  if (name.length === 0) throw new HubError("room is empty");
  if (name.length > LIMITS.roomName) throw new HubError(`room must be at most ${LIMITS.roomName} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new HubError("room must not contain control characters");
  return name;
}

/**
 * 全部の部屋と記録を持つ 1 つの Durable Object（SQLite）。
 * 書き込みはここで直列になるので、seq は部屋をまたいで単調に増える。
 */
export class Hub extends DurableObject {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        name TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_seq INTEGER,
        last_at TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        room TEXT NOT NULL,
        author TEXT NOT NULL,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_room_seq ON messages (room, seq);
      CREATE INDEX IF NOT EXISTS rooms_last_seq ON rooms (last_seq);
      CREATE TABLE IF NOT EXISTS hits (kind TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS hits_kind_key_at ON hits (kind, key, at);
      CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  /** 件数と最後の書き込みは rooms に持っておく。一覧が記録を全部なめないように（無料枠の読み取り上限対策）。 */
  listRooms(): Room[] {
    return this.sql
      .exec(
        `SELECT name, created_at, created_by, message_count, last_seq, last_at
           FROM rooms ORDER BY COALESCE(last_seq, 0) DESC, created_at DESC LIMIT 500`,
      )
      .toArray() as unknown as Room[];
  }

  /**
   * 回数の見張り。windowMs の間に key で limit 回を超えたら false。
   * 合言葉の総当たりと、OAuth 登録の連打（KV 書き込みの無料枠）を止める。
   */
  hit(kind: string, key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    if (Math.random() < 0.02) this.sql.exec(`DELETE FROM hits WHERE at < ?`, now - 86400_000);
    const n = (this.sql.exec(`SELECT COUNT(*) AS n FROM hits WHERE kind = ? AND key = ? AND at > ?`, kind, key, now - windowMs).one() as { n: number }).n;
    if (n >= limit) return false;
    this.sql.exec(`INSERT INTO hits (kind, key, at) VALUES (?, ?, ?)`, kind, key, now);
    return true;
  }

  /**
   * 合言葉を 1 回試してよいか。数えるのと記録するのを 1 回の呼び出しで行うので、同時に送られても上限をすり抜けない。
   * 先に「失敗」として記録し、合っていたら forgive() で消す。
   * - 1 つの送り元（IP、IPv6 は /64）からは window に perKey 回まで。
   * - 全体で globalSoft 回を超えたら締め出さず、全体で slowMs ごとに 1 回だけ試せるようにする（持ち主が必ずいつかは入れるように）。
   */
  attempt(key: string, perKey: number, globalSoft: number, windowMs: number, slowMs: number): { ok: true; ids: number[] } | { ok: false; reason: "key" | "slow" } {
    const now = Date.now();
    const since = now - windowMs;
    const count = (k: string) =>
      (this.sql.exec(`SELECT COUNT(*) AS n FROM hits WHERE kind = 'pw' AND key = ? AND at > ?`, k, since).one() as { n: number }).n;
    if (count(key) >= perKey) return { ok: false, reason: "key" };
    if (count("*") >= globalSoft) {
      const last = (this.sql.exec(`SELECT MAX(at) AS at FROM hits WHERE kind = 'pw' AND key = '*'`).one() as { at: number | null }).at ?? 0;
      if (now - last < slowMs) return { ok: false, reason: "slow" };
    }
    const ids = [key, "*"].map(
      (k) => (this.sql.exec(`INSERT INTO hits (kind, key, at) VALUES ('pw', ?, ?) RETURNING rowid AS id`, k, now).one() as { id: number }).id,
    );
    return { ok: true, ids };
  }

  forgive(ids: number[]): void {
    for (const id of ids) this.sql.exec(`DELETE FROM hits WHERE rowid = ? AND kind = 'pw'`, id);
  }

  /** 名前ごとのランダムな鍵。初めて呼ばれた時に作り、以後は同じ物を返す。 */
  secret(name: string): string {
    const row = this.sql.exec(`SELECT value FROM secrets WHERE name = ?`, name).toArray()[0] as { value: string } | undefined;
    if (row) return row.value;
    const value = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    this.sql.exec(`INSERT INTO secrets (name, value) VALUES (?, ?)`, name, value);
    return value;
  }

  /**
   * after を渡すとそれより新しい物を古い順に返す（続きを読む用）。
   * 渡さないと最新の limit 件を古い順に返す。
   */
  readRoom(rawRoom: string, after?: number, limit?: number): { room: string; exists: boolean; messages: Message[]; latest_seq: number | null } {
    const room = cleanRoomName(rawRoom);
    const n = Math.min(Math.max(1, Math.floor(limit ?? LIMITS.readDefault)), LIMITS.readMax);
    const exists = this.sql.exec(`SELECT 1 FROM rooms WHERE name = ?`, room).toArray().length > 0;
    let messages: Message[];
    if (typeof after === "number" && Number.isFinite(after)) {
      messages = this.sql
        .exec(`SELECT seq, room, author, text, created_at FROM messages WHERE room = ? AND seq > ? ORDER BY seq ASC LIMIT ?`, room, Math.floor(after), n)
        .toArray() as unknown as Message[];
    } else {
      messages = (
        this.sql
          .exec(`SELECT seq, room, author, text, created_at FROM messages WHERE room = ? ORDER BY seq DESC LIMIT ?`, room, n)
          .toArray() as unknown as Message[]
      ).reverse();
    }
    const latest = this.sql.exec(`SELECT MAX(seq) AS s FROM messages WHERE room = ?`, room).one() as { s: number | null };
    return { room, exists, messages, latest_seq: latest.s };
  }

  /** 部屋が無ければ作ってから書く。 */
  post(rawRoom: string, rawAuthor: string, rawText: string): Message {
    const room = cleanRoomName(rawRoom);
    const author = String(rawAuthor ?? "").trim().slice(0, LIMITS.author) || "unknown";
    if (typeof rawText !== "string") throw new HubError("text must be a string");
    const text = rawText.replace(/\s+$/, "");
    if (text.trim().length === 0) throw new HubError("text is empty");
    if (text.length > LIMITS.text) throw new HubError(`text must be at most ${LIMITS.text} characters`);
    const now = new Date().toISOString();
    this.sql.exec(`INSERT OR IGNORE INTO rooms (name, created_at, created_by) VALUES (?, ?, ?)`, room, now, author);
    const row = this.sql
      .exec(`INSERT INTO messages (room, author, text, created_at) VALUES (?, ?, ?, ?) RETURNING seq`, room, author, text, now)
      .one() as { seq: number };
    this.sql.exec(
      `UPDATE rooms SET message_count = message_count + 1, last_seq = ?, last_at = ? WHERE name = ?`,
      row.seq,
      now,
      room,
    );
    return { seq: row.seq, room, author, text, created_at: now };
  }
}
