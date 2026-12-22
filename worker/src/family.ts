/**
 * 가족 혈압 보기 서버 (시험판). PC에서 시험: npm run local
 *
 * No accounts: each phone makes a random secret and sends it as a Bearer token;
 * only its SHA-256 hash is stored. A parent's phone shows a 6-digit code, a child
 * types it, and nothing is shared until the parent allows that child.
 *
 *   POST /family/code    { link? }         -> { code, expiresAt }  (link: a child inviting another viewer)
 *   POST /family/join    { code, name }    -> { link, status }
 *   POST /family/answer  { link, allow }   -> { ok }               (parent only)
 *   POST /family/leave   { link }          -> { ok }               (parent or child)
 *   POST /family/push    { days }          -> { ok, stored }       (parent; dropped when nobody may see it)
 *   POST /family/state   {}                -> { viewers, watching }
 */
import { DurableObject } from "cloudflare:workers";

export interface FamilyEnv {
  FAMILY: DurableObjectNamespace<FamilyHub>;
}

const CODE_MS = 10 * 60_000;
const PENDING_MS = 3 * 24 * 60 * 60_000;
const KEEP_MS = 90 * 24 * 60 * 60_000; // readings nobody has updated for this long are deleted
const MAX_FAILS = 10; // wrong codes per phone or address within CODE_MS
const MAX_VIEWERS = 8;
const MAX_DAYS = 14;

interface Day {
  date: string;
  sys?: number;
  dia?: number;
  pulse?: number;
  time?: string;
  med?: boolean;
}

type LinkRow = { id: string; parent: string; child: string; name: string; status: string; at: number };
type Reply = { status: number; body: unknown };

const ok = (body: unknown): Reply => ({ status: 200, body });
const fail = (status: number, error: string): Reply => ({ status, body: { error } });

const inRange = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** Keep only the known fields, so nothing else from the phone can end up stored. */
export function cleanDays(input: unknown): Day[] | null {
  if (!Array.isArray(input) || input.length > MAX_DAYS * 2) return null;
  const out: Day[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) return null;
    const day: Day = { date: r.date };
    if (inRange(r.sys, 40, 300) && inRange(r.dia, 20, 200)) {
      day.sys = r.sys;
      day.dia = r.dia;
      if (inRange(r.pulse, 20, 250)) day.pulse = r.pulse;
      if (typeof r.time === "string" && /^\d{2}:\d{2}$/.test(r.time)) day.time = r.time;
    }
    if (r.med === true) day.med = true;
    if (day.sys || day.med) out.push(day);
  }
  return out;
}

export class FamilyHub extends DurableObject<FamilyEnv> {
  private sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: FamilyEnv) {
    super(ctx, env);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS codes (code TEXT PRIMARY KEY, parent TEXT NOT NULL, maker TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS links (id TEXT PRIMARY KEY, parent TEXT NOT NULL, child TEXT NOT NULL, name TEXT NOT NULL,
        status TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE (parent, child));
      CREATE TABLE IF NOT EXISTS vitals (parent TEXT PRIMARY KEY, days TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS fails (who TEXT NOT NULL, at INTEGER NOT NULL);
    `);
  }

  private rows<T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]): T[] {
    return this.sql.exec<T>(query, ...args).toArray();
  }

  private cleanUp(now: number) {
    this.sql.exec("DELETE FROM codes WHERE expires <= ?", now);
    this.sql.exec("DELETE FROM fails WHERE at <= ?", now - CODE_MS);
    this.sql.exec("DELETE FROM links WHERE status = 'pending' AND at <= ?", now - PENDING_MS);
    this.sql.exec("DELETE FROM vitals WHERE at <= ?", now - KEEP_MS);
  }

  private link(id: unknown): LinkRow | undefined {
    return typeof id === "string" ? this.rows<LinkRow>("SELECT * FROM links WHERE id = ?", id)[0] : undefined;
  }

  /** Nobody may see it any more: do not keep it. */
  private dropUnseen(parent: string) {
    this.sql.exec(
      "DELETE FROM vitals WHERE parent = ? AND NOT EXISTS (SELECT 1 FROM links WHERE parent = ? AND status = 'ok')",
      parent,
      parent,
    );
  }

  async handle(action: string, me: string, ip: string, body: Record<string, unknown>): Promise<Reply> {
    const now = Date.now();
    this.cleanUp(now);
    switch (action) {
      case "code":
        return this.makeCode(me, body.link, now);
      case "join":
        return this.join(me, ip, body, now);
      case "answer": {
        const l = this.link(body.link);
        if (!l || l.parent !== me) return fail(404, "no link");
        if (body.allow === true) this.sql.exec("UPDATE links SET status = 'ok', at = ? WHERE id = ? AND status = 'pending'", now, l.id);
        else this.sql.exec("DELETE FROM links WHERE id = ? AND status = 'pending'", l.id);
        return ok({ ok: true });
      }
      case "leave": {
        const l = this.link(body.link);
        if (!l || (l.parent !== me && l.child !== me)) return fail(404, "no link");
        this.sql.exec("DELETE FROM links WHERE id = ?", l.id);
        // a code made by someone who can no longer see the parent must not work either
        this.sql.exec("DELETE FROM codes WHERE parent = ? AND maker = ?", l.parent, l.child);
        this.dropUnseen(l.parent);
        return ok({ ok: true });
      }
      case "push": {
        const days = cleanDays(body.days);
        if (!days) return fail(400, "bad request");
        const seen = this.rows("SELECT 1 AS x FROM links WHERE parent = ? AND status = 'ok' LIMIT 1", me).length > 0;
        if (seen) {
          this.sql.exec("INSERT OR REPLACE INTO vitals (parent, days, at) VALUES (?, ?, ?)", me, JSON.stringify(days), now);
        }
        return ok({ ok: true, stored: seen });
      }
      case "state":
        return this.state(me);
      default:
        return fail(404, "not found");
    }
  }

  private makeCode(me: string, linkId: unknown, now: number): Reply {
    let parent = me;
    if (linkId !== undefined) {
      const l = this.link(linkId);
      if (!l || l.child !== me || l.status !== "ok") return fail(404, "no link");
      parent = l.parent;
    }
    this.sql.exec("DELETE FROM codes WHERE parent = ? AND maker = ?", parent, me);
    for (let i = 0; i < 20; i++) {
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, "0");
      if (this.rows("SELECT 1 AS x FROM codes WHERE code = ?", code).length) continue;
      this.sql.exec("INSERT INTO codes (code, parent, maker, expires) VALUES (?, ?, ?, ?)", code, parent, me, now + CODE_MS);
      return ok({ code, expiresAt: now + CODE_MS });
    }
    return fail(503, "busy");
  }

  private join(me: string, ip: string, body: Record<string, unknown>, now: number): Reply {
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 12) : "";
    if (typeof body.code !== "string" || !name) return fail(400, "bad request");
    const tried = this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM fails WHERE who IN (?, ?)", me, "ip:" + ip)[0].n;
    if (tried >= MAX_FAILS) return fail(429, "too many tries");
    const found = this.rows<{ parent: string }>("SELECT parent FROM codes WHERE code = ?", body.code)[0];
    if (!found) {
      this.sql.exec("INSERT INTO fails (who, at) VALUES (?, ?)", ip ? "ip:" + ip : me, now);
      return fail(404, "wrong code");
    }
    if (found.parent === me) return fail(409, "own code");
    const old = this.rows<LinkRow>("SELECT * FROM links WHERE parent = ? AND child = ?", found.parent, me)[0];
    if (!old) {
      const n = this.rows<{ n: number }>("SELECT COUNT(*) AS n FROM links WHERE parent = ?", found.parent)[0].n;
      if (n >= MAX_VIEWERS) return fail(409, "full");
    }
    this.sql.exec("DELETE FROM codes WHERE code = ?", body.code); // one code, one phone
    if (old) return ok({ link: old.id, status: old.status });
    const id = crypto.randomUUID();
    this.sql.exec("INSERT INTO links (id, parent, child, name, status, at) VALUES (?, ?, ?, ?, 'pending', ?)", id, found.parent, me, name, now);
    return ok({ link: id, status: "pending" });
  }

  private state(me: string): Reply {
    const viewers = this.rows<LinkRow>("SELECT * FROM links WHERE parent = ? ORDER BY at", me).map((l) => ({
      link: l.id,
      name: l.name,
      status: l.status,
      since: l.at,
    }));
    const watching = this.rows<LinkRow>("SELECT * FROM links WHERE child = ? ORDER BY at", me).map((l) => {
      const v = l.status === "ok" ? this.rows<{ days: string }>("SELECT days FROM vitals WHERE parent = ?", l.parent)[0] : undefined;
      return { link: l.id, status: l.status, days: v ? (JSON.parse(v.days) as Day[]) : [] };
    });
    return ok({ viewers, watching });
  }
}

async function hashSecret(secret: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Handles POST /family/<action>. */
export async function handleFamily(request: Request, env: FamilyEnv): Promise<Response> {
  const send = (r: Reply) => Response.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
  if (request.method !== "POST") return send(fail(405, "method not allowed"));
  const secret = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!secret) return send(fail(401, "no key"));
  const text = await request.text();
  if (text.length > 8_000) return send(fail(413, "too big"));
  let body: unknown;
  try {
    body = JSON.parse(text || "{}");
  } catch {
    return send(fail(400, "bad request"));
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return send(fail(400, "bad request"));
  const action = new URL(request.url).pathname.slice("/family/".length);
  const hub = env.FAMILY.get(env.FAMILY.idFromName("hub"), { locationHint: "apac" });
  const ip = request.headers.get("CF-Connecting-IP") ?? "";
  return send(await hub.handle(action, await hashSecret(secret), ip, body as Record<string, unknown>));
}
