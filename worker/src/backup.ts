/**
 * 자동 백업 서버. PC에서 시험: npm run local
 *
 * No accounts: turning backup on gives the person a 12-digit recovery number. The
 * number is the only key (sent as a Bearer token) and is never stored; one vault
 * object per number is found by its SHA-256 hash.
 * One phone at a time writes to a vault: restoring on another phone moves it there.
 *
 *   POST /backup/create { device }                      -> { code }
 *   POST /backup/save   { device, state, photos: id[] } -> { at, need: id[] }  (photos not listed are deleted)
 *   POST /backup/photo  { device, id, data }            -> { ok }
 *   POST /backup/open   { device }                      -> { state, photos: id[], at }  (restore)
 *   POST /backup/get    { device, id }                  -> { data }
 *   POST /backup/drop   { device }                      -> { ok }               (turn off, delete all)
 */
import { DurableObject } from "cloudflare:workers";

export interface BackupEnv {
  BACKUP: DurableObjectNamespace<BackupVault>;
}

const KEEP_MS = 365 * 24 * 60 * 60_000; // a backup nobody has used for this long is deleted
const GATE_MS = 10 * 60_000;
const MAX_FAILS = 10; // wrong numbers per address within GATE_MS
const MAX_NEW = 10; // new backups per address within GATE_MS
const MAX_TEXT = 1_800_000; // one SQLite row holds at most 2 MB
const MAX_PHOTOS = 1_500;
const MAX_PHOTO_BYTES = 300_000_000;

type Reply = { status: number; body: unknown };
const ok = (body: unknown): Reply => ({ status: 200, body });
const fail = (status: number, error: string): Reply => ({ status, body: { error } });
const isId = (v: unknown): v is string => typeof v === "string" && /^[\w:.-]{1,80}$/.test(v);
const isDevice = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{32}$/.test(v);
const bytes = (s: string) => new TextEncoder().encode(s).length;

export class BackupVault extends DurableObject<BackupEnv> {
  private sql = this.ctx.storage.sql;

  /* Tables are made only when needed, so trying a wrong number stores nothing. */
  private has(table: string): boolean {
    return this.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length > 0;
  }

  /** Used by the object kept per address: counts tries, forgets them after GATE_MS. */
  async tooMany(kind: "fail" | "new"): Promise<boolean> {
    if (!this.has("tries")) return false;
    const n = this.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM tries WHERE kind = ? AND at > ?", kind, Date.now() - GATE_MS)
      .one().n;
    return n >= (kind === "fail" ? MAX_FAILS : MAX_NEW);
  }
  async count(kind: "fail" | "new"): Promise<void> {
    this.sql.exec("CREATE TABLE IF NOT EXISTS tries (kind TEXT NOT NULL, at INTEGER NOT NULL)");
    this.sql.exec("INSERT INTO tries (kind, at) VALUES (?, ?)", kind, Date.now());
    await this.ctx.storage.setAlarm(Date.now() + GATE_MS);
  }

  /** Nothing used it for a long time (a vault), or the tries are old (an address). */
  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  /** False when this number is already taken. */
  async create(device: string): Promise<boolean> {
    if (this.has("vault")) return false;
    this.sql.exec("CREATE TABLE vault (one INTEGER PRIMARY KEY CHECK (one = 1), device TEXT NOT NULL, state TEXT, at INTEGER)");
    this.sql.exec("CREATE TABLE photos (id TEXT PRIMARY KEY, data TEXT NOT NULL, size INTEGER NOT NULL)");
    this.sql.exec("INSERT INTO vault (one, device) VALUES (1, ?)", device);
    await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
    return true;
  }

  /** null = there is no backup with this number. */
  async handle(action: string, body: Record<string, unknown>): Promise<Reply | null> {
    if (!this.has("vault")) return null;
    const now = Date.now();
    const row = this.sql.exec<{ device: string; state: string | null; at: number | null }>("SELECT device, state, at FROM vault").one();
    if (action === "open") {
      if (!row.state) return fail(409, "empty");
      this.sql.exec("UPDATE vault SET device = ?", body.device as string);
      await this.ctx.storage.setAlarm(now + KEEP_MS);
      return ok({ state: row.state, photos: this.photoIds(), at: row.at });
    }
    if (row.device !== body.device) return fail(409, "moved");
    switch (action) {
      case "get": {
        const p = isId(body.id) ? this.sql.exec<{ data: string }>("SELECT data FROM photos WHERE id = ?", body.id).toArray()[0] : undefined;
        return p ? ok({ data: p.data }) : fail(404, "no photo");
      }
      case "save": {
        if (typeof body.state !== "string" || !Array.isArray(body.photos) || !body.photos.every(isId)) return fail(400, "bad request");
        if (bytes(body.state) > MAX_TEXT || body.photos.length > MAX_PHOTOS * 2) return fail(413, "too big");
        const keep = new Set<string>(body.photos);
        for (const id of this.photoIds()) if (!keep.has(id)) this.sql.exec("DELETE FROM photos WHERE id = ?", id);
        this.sql.exec("UPDATE vault SET state = ?, at = ?", body.state, now);
        await this.ctx.storage.setAlarm(now + KEEP_MS);
        const have = new Set(this.photoIds());
        return ok({ at: now, need: [...keep].filter((id) => !have.has(id)) });
      }
      case "photo": {
        if (!isId(body.id) || typeof body.data !== "string" || !body.data.startsWith("data:image/")) return fail(400, "bad request");
        if (body.data.length > MAX_TEXT) return fail(413, "too big");
        const used = this.sql.exec<{ n: number; size: number | null }>("SELECT COUNT(*) AS n, SUM(size) AS size FROM photos").one();
        if (used.n >= MAX_PHOTOS || (used.size ?? 0) + body.data.length > MAX_PHOTO_BYTES) return fail(409, "full");
        this.sql.exec("INSERT OR REPLACE INTO photos (id, data, size) VALUES (?, ?, ?)", body.id, body.data, body.data.length);
        return ok({ ok: true });
      }
      case "drop":
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        return ok({ ok: true });
      default:
        return fail(404, "not found");
    }
  }

  private photoIds(): string[] {
    return this.sql.exec<{ id: string }>("SELECT id FROM photos").toArray().map((p) => p.id);
  }
}

function newCode(): string {
  let code = "";
  while (code.length < 12) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) if (b < 250 && code.length < 12) code += b % 10;
  }
  return code;
}

async function vaultOf(env: BackupEnv, code: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("meal-signal-backup:" + code));
  const hash = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return env.BACKUP.get(env.BACKUP.idFromName("vault:" + hash), { locationHint: "apac" });
}

/** Handles POST /backup/<action>. */
export async function handleBackup(request: Request, env: BackupEnv): Promise<Response> {
  const send = (r: Reply) => Response.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "POST") return send(fail(405, "method not allowed"));
  const action = new URL(request.url).pathname.slice("/backup/".length);
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  const gate = env.BACKUP.get(env.BACKUP.idFromName("gate:" + ip), { locationHint: "apac" });

  const code = /^Bearer (\d{12})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!code && action !== "create") return send(fail(401, "no key"));
  if (Number(request.headers.get("Content-Length") ?? 0) > 6_000_000) return send(fail(413, "too big"));
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || !isDevice(body.device)) return send(fail(400, "bad request"));

  if (!code || action === "create") {
    if (await gate.tooMany("new")) return send(fail(429, "too many tries"));
    await gate.count("new");
    for (let i = 0; i < 5; i++) {
      const made = newCode();
      if (await (await vaultOf(env, made)).create(body.device)) return send(ok({ code: made }));
    }
    return send(fail(503, "busy"));
  }

  // Only "open" works with the number alone, so it is the one that can be guessed.
  // Everything else also needs the phone's own id, and phones that share an address
  // (mobile networks) must keep saving while somebody else types wrong numbers.
  if (action === "open" && (await gate.tooMany("fail"))) return send(fail(429, "too many tries"));
  const reply = (await (await vaultOf(env, code)).handle(action, body)) as Reply | null;
  if (reply && !(action !== "open" && reply.status === 409 && (reply.body as { error: string }).error === "moved")) return send(reply);
  if (await gate.tooMany("fail")) return send(fail(429, "too many tries"));
  await gate.count("fail");
  return send(reply ?? fail(404, "wrong code"));
}
