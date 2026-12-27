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
  GOOGLE_CLIENT_ID?: string;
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

  /** Google account sign-in for a vault keyed by Google sub hash. */
  async googleAuth(device: string, mode: "start" | "restore" | "overwrite"): Promise<Reply> {
    const now = Date.now();
    const token = newHexToken();
    const saveToken = () => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS session (one INTEGER PRIMARY KEY CHECK (one = 1), token TEXT NOT NULL)");
      this.sql.exec("INSERT OR REPLACE INTO session (one, token) VALUES (1, ?)", token);
    };
    const ensureTables = () => {
      this.sql.exec("CREATE TABLE IF NOT EXISTS vault (one INTEGER PRIMARY KEY CHECK (one = 1), device TEXT NOT NULL, state TEXT, at INTEGER)");
      this.sql.exec("CREATE TABLE IF NOT EXISTS photos (id TEXT PRIMARY KEY, data TEXT NOT NULL, size INTEGER NOT NULL)");
    };

    if (mode === "restore") {
      if (!this.has("vault")) return fail(404, "empty");
      const row = this.sql.exec<{ device: string; state: string | null; at: number | null }>("SELECT device, state, at FROM vault").one();
      if (!row.state) return fail(404, "empty");
      this.sql.exec("UPDATE vault SET device = ?", device);
      saveToken();
      await this.ctx.storage.setAlarm(now + KEEP_MS);
      return ok({ status: "restored", token, state: row.state, photos: this.photoIds(), at: row.at });
    }

    if (mode === "overwrite") {
      ensureTables();
      this.sql.exec("DELETE FROM photos");
      this.sql.exec("INSERT OR REPLACE INTO vault (one, device, state, at) VALUES (1, ?, NULL, NULL)", device);
      saveToken();
      await this.ctx.storage.setAlarm(now + KEEP_MS);
      return ok({ status: "ready", token });
    }

    // mode === "start"
    if (this.has("vault")) {
      const row = this.sql.exec<{ device: string; state: string | null; at: number | null }>("SELECT device, state, at FROM vault").one();
      if (row.state) {
        if (row.device === device) {
          saveToken();
          await this.ctx.storage.setAlarm(now + KEEP_MS);
          return ok({ status: "ready", token, at: row.at });
        }
        return ok({ status: "exists", at: row.at });
      }
    }
    ensureTables();
    this.sql.exec("INSERT OR REPLACE INTO vault (one, device, state, at) VALUES (1, ?, NULL, NULL)", device);
    saveToken();
    await this.ctx.storage.setAlarm(now + KEEP_MS);
    return ok({ status: "ready", token });
  }

  /** null = there is no backup with this number. */
  async handle(action: string, body: Record<string, unknown>, googleToken?: string): Promise<Reply | null> {
    if (!this.has("vault")) return null;
    if (googleToken) {
      if (!this.has("session")) return fail(401, "wrong token");
      const s = this.sql.exec<{ token: string }>("SELECT token FROM session").toArray()[0];
      if (!s || s.token !== googleToken) return fail(409, "moved");
    }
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

function newHexToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function vaultOf(env: BackupEnv, code: string) {
  const hash = await sha256Hex("meal-signal-backup:" + code);
  return env.BACKUP.get(env.BACKUP.idFromName("vault:" + hash), { locationHint: "apac" });
}

async function verifyGoogleToken(idToken: string, expectedAud: string): Promise<{ sub: string; email: string } | null> {
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  if (!res.ok) return null;
  const info = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!info || info.aud !== expectedAud || typeof info.sub !== "string" || !info.sub) return null;
  if (info.email_verified !== "true" && info.email_verified !== true) return null;
  return { sub: info.sub, email: typeof info.email === "string" ? info.email : "" };
}

/** Handles POST /backup/<action>. */
export async function handleBackup(request: Request, env: BackupEnv): Promise<Response> {
  const send = (r: Reply) => Response.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "POST") return send(fail(405, "method not allowed"));
  const action = new URL(request.url).pathname.slice("/backup/".length);
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  const gate = env.BACKUP.get(env.BACKUP.idFromName("gate:" + ip), { locationHint: "apac" });

  if (Number(request.headers.get("Content-Length") ?? 0) > 6_000_000) return send(fail(413, "too big"));
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || !isDevice(body.device)) return send(fail(400, "bad request"));

  if (action === "google") {
    if (!env.GOOGLE_CLIENT_ID) return send(fail(503, "google not configured"));
    const idToken = typeof body.idToken === "string" ? body.idToken : "";
    const mode = body.mode === "restore" || body.mode === "overwrite" ? body.mode : "start";
    if (!idToken || idToken.length > 8000) return send(fail(400, "bad request"));
    if (await gate.tooMany("fail")) return send(fail(429, "too many tries"));
    const verified = await verifyGoogleToken(idToken, env.GOOGLE_CLIENT_ID);
    if (!verified) {
      await gate.count("fail");
      return send(fail(401, "invalid google token"));
    }
    const vaultHash = await sha256Hex("meal-signal-google:" + verified.sub);
    const vault = env.BACKUP.get(env.BACKUP.idFromName("google:" + vaultHash), { locationHint: "apac" });
    const reply = (await vault.googleAuth(body.device, mode)) as Reply;
    if (reply.status !== 200) return send(reply);
    const resBody: Record<string, unknown> = { ...(reply.body as Record<string, unknown>), email: verified.email };
    if (typeof resBody.token === "string") {
      resBody.code = `g.${vaultHash}.${resBody.token}`;
      delete resBody.token;
    }
    return send(ok(resBody));
  }

  const auth = request.headers.get("Authorization") ?? "";
  const code = /^Bearer (\d{12})$/.exec(auth)?.[1];
  const gMatch = /^Bearer g\.([0-9a-f]{64})\.([0-9a-f]{32})$/.exec(auth);
  if (!code && !gMatch && action !== "create") return send(fail(401, "no key"));

  if (gMatch) {
    const [, vaultHash, gToken] = gMatch;
    const vault = env.BACKUP.get(env.BACKUP.idFromName("google:" + vaultHash), { locationHint: "apac" });
    const reply = (await vault.handle(action, body, gToken)) as Reply | null;
    return send(reply ?? fail(404, "wrong code"));
  }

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
