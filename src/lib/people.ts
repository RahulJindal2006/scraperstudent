/**
 * The per-user contact cache. A person found once is kept, so a later run reuses their
 * details and email instead of paying a provider again. Rows belong to one user and are
 * never shared between users.
 */
import { j, type Queryable } from "./db";
import { canonicalLinkedinUrl, linkedinKey, nameKeyFromParts, normalizeCountry, normalizeEmail, obfuscatedLastMatches, registrableDomain, splitName, titleCaseName } from "./normalize";
import type { PersonHit } from "./providers/types";

export type PersonRow = {
  id: string;
  user_id: string;
  kind: "person" | "generic";
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
  last_obf: string | null;
  name_key: string | null;
  title: string | null;
  company_name: string | null;
  company_domain: string | null;
  linkedin_url: string | null;
  linkedin_key: string | null;
  location: string | null;
  city: string | null;
  state: string | null;
  country: string | null;
  email: string | null;
  email_source: string | null;
  email_provider_status: string | null;
  email_inferred: boolean;
  email_check: string | null;
  email_flags: string[];
  verify_source: string | null;
  verify_status: string | null;
  verified_at: Date | null;
  email_attempts: Record<string, { at: string; result: string; reason?: string }>;
  provider_ids: Record<string, string>;
  sources: string[];
};

type Names = { first: string | null; last: string | null; lastObf: string | null; full: string | null; key: string | null };

function namesOf(hit: PersonHit): Names {
  let first = hit.firstName?.trim() || null;
  let last = hit.lastName?.trim() || null;
  const lastObf = last ? null : hit.lastNameObfuscated?.trim() || null;
  if ((!first || !last) && hit.fullName && !lastObf) {
    const parts = hit.fullName.trim().split(/\s+/);
    if (parts.length >= 2) {
      first ??= parts[0];
      last ??= parts.slice(1).join(" ");
    } else first ??= parts[0] ?? null;
  }
  first = first ? titleCaseName(first) : null;
  last = last ? titleCaseName(last) : null;
  const full = last ? `${first ?? ""} ${last}`.trim() : first && lastObf ? `${first} ${lastObf}` : (hit.fullName?.trim() ?? first);
  // The key drops middle names, so "Mary Anne Lee" and "Mary Lee" compare equal.
  const split = last ? splitName(`${first ?? ""} ${last}`) : null;
  return { first, last, lastObf, full: full || null, key: split?.last ? nameKeyFromParts(split.first, split.last) : null };
}

export async function getPerson(q: Queryable, id: string): Promise<PersonRow | null> {
  return (await q.query<PersonRow>("select * from people where id = $1", [id])).rows[0] ?? null;
}

async function findExisting(q: Queryable, userId: string, provider: string, hit: PersonHit, names: Names, domain: string, exceptId?: string, ownIds: Record<string, string> = {}): Promise<PersonRow | null> {
  const ids: Record<string, string> = { ...ownIds, ...(hit.providerPersonId ? { [provider]: String(hit.providerPersonId) } : {}) };
  // One source never lists the same person under two ids, so differing ids mean different people.
  const sameSourceDifferentId = (row: PersonRow) => Object.entries(ids).some(([p, id]) => row.provider_ids?.[p] && row.provider_ids[p] !== id);
  const not = exceptId ? " and id <> $3" : "";
  const extra = exceptId ? [exceptId] : [];
  if (hit.providerPersonId) {
    const r = await q.query<PersonRow>(`select * from people where user_id = $1 and provider_ids @> $2::jsonb${not} limit 1`, [userId, j({ [provider]: String(hit.providerPersonId) }), ...extra]);
    if (r.rows[0]) return r.rows[0];
  }
  const li = linkedinKey(hit.linkedinUrl ?? null);
  if (li) {
    const r = await q.query<PersonRow>(`select * from people where user_id = $1 and linkedin_key = $2${not} limit 1`, [userId, li, ...extra]);
    if (r.rows[0]) return r.rows[0];
  }
  if (names.key) {
    const r = await q.query<PersonRow>(`select * from people where user_id = $1 and name_key = $2${exceptId ? " and id <> $4" : ""} and company_domain = any($3::text[]) limit 1`, [
      userId,
      names.key,
      [...new Set([domain, registrableDomain(domain)])],
      ...extra,
    ]);
    if (r.rows[0]) return r.rows[0];
  }
  const email = normalizeEmail(hit.email ?? null);
  if (email) {
    const r = await q.query<PersonRow>(`select * from people where user_id = $1 and email = $2${not} limit 1`, [userId, email, ...extra]);
    if (r.rows[0]) return r.rows[0];
  }
  // One source hides the surname ("Hu***n") and another shows it ("Huffman"): same first name,
  // same company and a surname that fits the pattern is treated as the same person, as long
  // as exactly one person fits. This avoids paying to reveal someone we already know.
  if (names.first && domain && (names.lastObf || names.last)) {
    const rows = (
      await q.query<PersonRow>(
        `select * from people where user_id = $1 and company_domain = $2 and lower(first_name) = lower($3) and kind = 'person'
           and ${names.lastObf ? "last_name is not null" : "last_name is null and last_obf is not null"}${exceptId ? " and id <> $4" : ""} limit 20`,
        [userId, domain, names.first, ...extra],
      )
    ).rows.filter((r) => !sameSourceDifferentId(r) && (names.lastObf ? obfuscatedLastMatches(names.lastObf, r.last_name) : obfuscatedLastMatches(r.last_obf, names.last)));
    if (rows.length === 1) return rows[0];
  }
  return null;
}

/**
 * Stage D (dedupe) happens here: a search hit either updates the person we already have
 * (matched by the source's id, LinkedIn URL, name + company domain, or address) or creates one.
 */
export async function upsertPersonFromHit(q: Queryable, userId: string, provider: string, hit: PersonHit, company: { name: string; domain: string }): Promise<PersonRow> {
  const names = namesOf(hit);
  const existing = await findExisting(q, userId, provider, hit, names, company.domain);
  const li = canonicalLinkedinUrl(hit.linkedinUrl ?? null);
  const country = normalizeCountry(hit.country ?? null);

  if (existing) {
    const ids = { ...existing.provider_ids, ...(hit.providerPersonId ? { [provider]: String(hit.providerPersonId) } : {}) };
    const sources = existing.sources.includes(provider) ? existing.sources : [...existing.sources, provider];
    const r = await q.query<PersonRow>(
      `update people set
         first_name = coalesce(first_name, $2), last_name = coalesce(last_name, $3),
         last_obf = case when coalesce(last_name, $3) is null then coalesce(last_obf, $4) else null end,
         full_name = case when last_name is null and $3::text is not null then $5 else coalesce(full_name, $5) end,
         name_key = coalesce(name_key, $6), title = coalesce($7, title), company_name = coalesce(company_name, $8),
         linkedin_url = coalesce(linkedin_url, $9), linkedin_key = coalesce(linkedin_key, $10),
         location = coalesce(location, $11), city = coalesce(city, $12), state = coalesce(state, $13), country = coalesce(country, $14),
         provider_ids = $15::jsonb, sources = $16::jsonb, updated_at = now()
       where id = $1 returning *`,
      [existing.id, names.first, names.last, names.lastObf, names.full, names.key, hit.title ?? null, hit.companyName ?? company.name, li, linkedinKey(li), hit.location ?? null, hit.city ?? null, hit.state ?? null, country, j(ids), j(sources)],
    );
    return r.rows[0];
  }

  const r = await q.query<PersonRow>(
    `insert into people (user_id, full_name, first_name, last_name, last_obf, name_key, title, company_name, company_domain,
                         linkedin_url, linkedin_key, location, city, state, country, provider_ids, sources)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17::jsonb) returning *`,
    [userId, names.full, names.first, names.last, names.lastObf, names.key, hit.title ?? null, hit.companyName ?? company.name, company.domain, li, linkedinKey(li), hit.location ?? null, hit.city ?? null, hit.state ?? null, country, j(hit.providerPersonId ? { [provider]: String(hit.providerPersonId) } : {}), j([provider])],
  );
  return r.rows[0];
}

/**
 * A lookup just revealed who this person is (full name, LinkedIn URL...). Store it, and if
 * that shows they are someone we already had under another source, fold the two together.
 */
export async function applyRevealed(q: Queryable, userId: string, person: PersonRow, provider: string, hit: PersonHit): Promise<PersonRow> {
  const names = namesOf({ ...hit, firstName: hit.firstName ?? person.first_name, lastName: hit.lastName ?? person.last_name });
  const li = canonicalLinkedinUrl(hit.linkedinUrl ?? null) ?? person.linkedin_url;
  const domain = person.company_domain ?? "";
  const twin = await findExisting(q, userId, provider, { linkedinUrl: li, email: null, providerPersonId: null }, names, domain, person.id, person.provider_ids);
  const country = normalizeCountry(hit.country ?? null);
  const r = await q.query<PersonRow>(
    `update people set
       first_name = coalesce($2, first_name), last_name = coalesce($3, last_name),
       last_obf = case when coalesce($3, last_name) is null then last_obf else null end,
       full_name = coalesce($4, full_name), name_key = coalesce($5, name_key),
       title = coalesce($6, title), linkedin_url = coalesce($7, linkedin_url), linkedin_key = coalesce($8, linkedin_key),
       location = coalesce($9, location), city = coalesce($10, city), state = coalesce($11, state), country = coalesce($12, country),
       updated_at = now()
     where id = $1 returning *`,
    [person.id, names.first, names.last, names.last ? names.full : null, names.key, hit.title ?? null, li, linkedinKey(li), hit.location ?? null, hit.city ?? null, hit.state ?? null, country],
  );
  let current = r.rows[0];
  if (twin) current = await mergePeople(q, current, twin);
  return current;
}

/** Fold `drop` into `keep`: keep's own values win, gaps are filled from drop, history is repointed. */
export async function mergePeople(q: Queryable, keep: PersonRow, drop: PersonRow): Promise<PersonRow> {
  // Contacts in runs: where both people appear in the same run, the kept person's row stays.
  await q.query(
    `delete from run_contacts d using run_contacts k
     where d.person_id = $2 and k.person_id = $1 and d.run_id = k.run_id`,
    [keep.id, drop.id],
  );
  await q.query("update run_contacts set person_id = $1 where person_id = $2", [keep.id, drop.id]);
  const takeEmail = !keep.email && drop.email;
  const r = await q.query<PersonRow>(
    `update people set
       title = coalesce(title, $2), linkedin_url = coalesce(linkedin_url, $3), linkedin_key = coalesce(linkedin_key, $4),
       location = coalesce(location, $5), city = coalesce(city, $6), state = coalesce(state, $7), country = coalesce(country, $8),
       email = coalesce(email, $9), email_source = case when $10 then $11 else email_source end,
       email_provider_status = case when $10 then $12 else email_provider_status end,
       email_inferred = case when $10 then $13 else email_inferred end,
       email_check = case when $10 then $14 else email_check end,
       email_flags = case when $10 then $15::jsonb else email_flags end,
       verify_source = case when $10 then $16 else verify_source end,
       verify_status = case when $10 then $17 else verify_status end,
       verified_at = case when $10 then $18 else verified_at end,
       email_attempts = $19::jsonb, provider_ids = $20::jsonb, sources = $21::jsonb, updated_at = now()
     where id = $1 returning *`,
    [
      keep.id, drop.title, drop.linkedin_url, drop.linkedin_key, drop.location, drop.city, drop.state, drop.country, drop.email,
      Boolean(takeEmail), drop.email_source, drop.email_provider_status, drop.email_inferred, drop.email_check, j(drop.email_flags ?? []),
      drop.verify_source, drop.verify_status, drop.verified_at,
      j({ ...drop.email_attempts, ...keep.email_attempts }), j({ ...drop.provider_ids, ...keep.provider_ids }), j([...new Set([...keep.sources, ...drop.sources])]),
    ],
  );
  await q.query("delete from people where id = $1", [drop.id]);
  return r.rows[0];
}

export async function setPersonEmail(q: Queryable, personId: string, input: { email: string; source: string; providerStatus: string | null; inferred: boolean }): Promise<PersonRow> {
  const r = await q.query<PersonRow>(
    `update people set email = $2, email_source = $3, email_provider_status = $4, email_inferred = $5,
       email_check = null, email_flags = '[]'::jsonb, verify_source = null, verify_status = null, verified_at = null, updated_at = now()
     where id = $1 returning *`,
    [personId, input.email, input.source, input.providerStatus, input.inferred],
  );
  return r.rows[0];
}

export async function recordAttempt(q: Queryable, person: PersonRow, provider: string, result: "found" | "none" | "error", reason?: string): Promise<void> {
  person.email_attempts = { ...person.email_attempts, [provider]: { at: new Date().toISOString(), result, ...(reason ? { reason } : {}) } };
  await q.query("update people set email_attempts = $2::jsonb, updated_at = now() where id = $1", [person.id, j(person.email_attempts)]);
}

/** Has this source already been asked about this person recently? Asking again would pay twice. */
export function alreadyAttempted(person: PersonRow, provider: string, maxAgeDays = 45): boolean {
  const a = person.email_attempts?.[provider];
  if (!a) return false;
  return Date.now() - Date.parse(a.at) < maxAgeDays * 86_400_000;
}
