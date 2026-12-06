import { getDb, type Queryable } from "../db";
import { canonicalLinkedinUrl, companyDomainOfEmail, linkedinKey, nameKey, normalizeEmail } from "../normalize";
import { buildIndex, type ContactedIndex, type ContactedRow } from "./match";
import type { ContactedEntry } from "./parse";

export type ContactedSource = "pasted" | "file" | "marked";

type Clean = { email: string; name: string | null; name_key: string | null; company: string | null; company_domain: string | null; linkedin_url: string | null; linkedin_key: string | null };

function clean(entries: ContactedEntry[]): Clean[] {
  const seen = new Map<string, Clean>();
  for (const e of entries) {
    const email = normalizeEmail(e.email);
    if (!email || seen.has(email)) continue;
    const name = (e.name ?? "").trim().slice(0, 120) || null;
    const li = canonicalLinkedinUrl(e.linkedinUrl ?? null);
    seen.set(email, {
      email,
      name,
      name_key: nameKey(name),
      company: (e.company ?? "").trim().slice(0, 160) || null,
      company_domain: companyDomainOfEmail(email),
      linkedin_url: li,
      linkedin_key: linkedinKey(li),
    });
  }
  return [...seen.values()];
}

/** Step shown before saving: how many are new, and how many are already on the list. */
export async function previewEntries(userId: string, entries: ContactedEntry[]): Promise<{ fresh: number; existing: number; valid: number }> {
  const rows = clean(entries);
  if (!rows.length) return { fresh: 0, existing: 0, valid: 0 };
  const db = await getDb();
  const r = await db.query<{ n: number }>(
    "select count(*)::int as n from already_contacted where user_id = $1 and email = any($2::text[])",
    [userId, rows.map((x) => x.email)],
  );
  const existing = r.rows[0]?.n ?? 0;
  return { fresh: rows.length - existing, existing, valid: rows.length };
}

/**
 * Add people to the list. Existing addresses are kept as they are (first source and date
 * win) but gain any name, company or LinkedIn URL they were missing.
 */
export async function addEntries(
  userId: string,
  entries: ContactedEntry[],
  source: ContactedSource,
  sourceDetail: string | null,
  q?: Queryable,
): Promise<{ added: number; existing: number }> {
  const rows = clean(entries);
  if (!rows.length) return { added: 0, existing: 0 };
  const db = q ?? (await getDb());
  let added = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const r = await db.query<{ inserted: boolean }>(
      `insert into already_contacted (user_id, email, name, name_key, company, company_domain, linkedin_url, linkedin_key, source, source_detail)
       select $1, t.email, t.name, t.name_key, t.company, t.company_domain, t.linkedin_url, t.linkedin_key, $3, $4
       from jsonb_to_recordset($2::jsonb) as t(email text, name text, name_key text, company text, company_domain text, linkedin_url text, linkedin_key text)
       on conflict (user_id, email) do update set
         name = coalesce(already_contacted.name, excluded.name),
         name_key = coalesce(already_contacted.name_key, excluded.name_key),
         company = coalesce(already_contacted.company, excluded.company),
         linkedin_url = coalesce(already_contacted.linkedin_url, excluded.linkedin_url),
         linkedin_key = coalesce(already_contacted.linkedin_key, excluded.linkedin_key)
       returning (xmax = 0) as inserted`,
      [userId, JSON.stringify(rows.slice(i, i + 500)), source, sourceDetail],
    );
    added += r.rows.filter((x) => x.inserted).length;
  }
  return { added, existing: rows.length - added };
}

export type ContactedListRow = {
  id: string;
  email: string;
  name: string | null;
  company: string | null;
  linkedin_url: string | null;
  source: string;
  source_detail: string | null;
  created_at: string;
};

export async function listEntries(userId: string, opts: { q?: string; limit?: number; offset?: number }): Promise<{ rows: ContactedListRow[]; total: number; filtered: number }> {
  const db = await getDb();
  const limit = Math.min(500, Math.max(1, opts.limit ?? 100));
  const offset = Math.max(0, opts.offset ?? 0);
  const term = (opts.q ?? "").trim().toLowerCase();
  const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const where = term ? "and (email like $2 or lower(coalesce(name, '')) like $2 or lower(coalesce(company, '')) like $2 or lower(coalesce(source_detail, '')) like $2)" : "";
  const params: unknown[] = term ? [userId, like] : [userId];
  const total = (await db.query<{ n: number }>("select count(*)::int as n from already_contacted where user_id = $1", [userId])).rows[0].n;
  const filtered = term ? (await db.query<{ n: number }>(`select count(*)::int as n from already_contacted where user_id = $1 ${where}`, params)).rows[0].n : total;
  const rows = (
    await db.query<ContactedListRow>(
      `select id, email, name, company, linkedin_url, source, source_detail, created_at
       from already_contacted where user_id = $1 ${where}
       order by created_at desc, email asc limit ${limit} offset ${offset}`,
      params,
    )
  ).rows.map((r) => ({ ...r, created_at: new Date(r.created_at).toISOString() }));
  return { rows, total, filtered };
}

export async function deleteEntry(userId: string, id: string): Promise<number> {
  const db = await getDb();
  return (await db.query("delete from already_contacted where user_id = $1 and id = $2", [userId, id])).rowCount;
}

export async function clearEntries(userId: string): Promise<number> {
  const db = await getDb();
  return (await db.query("delete from already_contacted where user_id = $1", [userId])).rowCount;
}

export async function allEntries(userId: string): Promise<ContactedListRow[]> {
  const db = await getDb();
  return (
    await db.query<ContactedListRow>(
      "select id, email, name, company, linkedin_url, source, source_detail, created_at from already_contacted where user_id = $1 order by created_at desc, email asc",
      [userId],
    )
  ).rows.map((r) => ({ ...r, created_at: new Date(r.created_at).toISOString() }));
}

/** Everything needed to check candidates against the list, loaded in one query. */
export async function loadContactedIndex(userId: string, q?: Queryable): Promise<ContactedIndex> {
  const db = q ?? (await getDb());
  const rows = (await db.query<ContactedRow>("select email, name, company_domain, linkedin_key from already_contacted where user_id = $1", [userId])).rows;
  return buildIndex(rows);
}

export async function contactedDomains(userId: string, q?: Queryable): Promise<Set<string>> {
  const db = q ?? (await getDb());
  const rows = (await db.query<{ company_domain: string }>("select distinct company_domain from already_contacted where user_id = $1 and company_domain is not null", [userId])).rows;
  return new Set(rows.map((r) => r.company_domain));
}
