/**
 * Stage C (find recruiters), stage D (dedupe, inside upsertPersonFromHit) and stage E
 * (skip already-contacted people BEFORE any credit is spent on them), followed by the
 * choice of who gets an email lookup.
 */
import { cacheGet, cacheKey, cachePut } from "../cache";
import { matchContacted } from "../contacted/match";
import { normalizeCountry, normalizeEmail, WEBMAIL_DOMAINS } from "../normalize";
import { getPerson, setPersonEmail, upsertPersonFromHit, type PersonRow } from "../people";
import { judgeTitle, searchTitles } from "../plan/titles";
import type { PeopleQuery, PeopleSearchResult } from "../providers/types";
import { peopleSearchLimit } from "../estimate";
import type { RunCtx, StageResult } from "./context";

export async function stagePeople(ctx: RunCtx): Promise<StageResult> {
  const { plan, db } = ctx;
  const titles = searchTitles(plan);
  const wantCountries = plan.locations.countries;
  // Enough candidates per company to survive skips and people with no email.
  const pool = Math.max(6, plan.maxPerCompany * 3);

  if (!ctx.sources("people").length) {
    await ctx.logOnce("no-people-source", "error", "No connected source can search for recruiters, so this run cannot find anyone. Check the notes under each source in Settings.");
  }

  for (;;) {
    const company = (
      await db.query<{ domain: string; name: string; hq_country: string | null }>(
        "select domain, name, hq_country from run_companies where run_id = $1 and status = 'active' and people_done = false order by order_idx limit 1",
        [ctx.run.id],
      )
    ).rows[0];
    if (!company) break;

    let kept = 0;
    const triedKey = `people:${company.domain}`;
    const tried = new Set<string>((ctx.state[triedKey] as string[] | undefined) ?? []);
    for (const id of ctx.sources("people")) {
      if (kept >= pool) break;
      if (tried.has(id)) continue;
      const limit = peopleSearchLimit(id, plan.maxPerCompany);
      const q: PeopleQuery = { company: { name: company.name, domain: company.domain }, titles, countries: wantCountries, states: plan.locations.states, cities: plan.locations.cities, limit };
      const key = cacheKey(q);
      let res = await cacheGet<PeopleSearchResult>(db, ctx.userId, id, "people", key, 14);
      if (!res) {
        const cost = ctx.adapter(id).meta.maxCost.peopleSearch?.(limit) ?? 0;
        // Free searches are used to build up spare candidates. A search that costs credits
        // is only made when the company is still short of its per-company quota.
        if (cost > 0 && kept >= plan.maxPerCompany) continue;
        if (!ctx.canSpend(id, cost)) {
          await ctx.capReached(id, "people searches");
          continue;
        }
        const out = await ctx.call(id, "people", (a, p) => a.searchPeople!(p, q));
        if (!out.ok) {
          if (out.waitMs) {
            ctx.state[triedKey] = [...tried];
            return { waitMs: out.waitMs };
          }
          continue;
        }
        res = out.value;
        await ctx.spend(id, "people_search", res.creditsUsed, { detail: company.domain });
        await cachePut(db, ctx.userId, id, "people", key, { ...res, creditsUsed: 0 });
      }
      tried.add(id);

      for (const hit of res.people) {
        const verdict = judgeTitle(hit.title, plan);
        if (!verdict.keep) {
          ctx.state.droppedTitles = Number(ctx.state.droppedTitles ?? 0) + 1;
          continue;
        }
        const country = normalizeCountry(hit.country ?? null);
        if (country && wantCountries.length && !wantCountries.includes(country)) {
          ctx.state.droppedLocation = Number(ctx.state.droppedLocation ?? 0) + 1;
          continue;
        }
        let person = await upsertPersonFromHit(db, ctx.userId, id, hit, company);
        // Some searches return the address too (Hunter Domain Search). Keep it: it is already paid for.
        const email = normalizeEmail(hit.email ?? null);
        if (email && !person.email && !WEBMAIL_DOMAINS.has(email.slice(email.lastIndexOf("@") + 1))) {
          person = await setPersonEmail(db, person.id, { email, source: id, providerStatus: hit.emailStatus ?? null, inferred: Boolean(hit.emailInferred) });
        }
        const inserted = await db.query(
          `insert into run_contacts (run_id, user_id, person_id, company_domain, status, title_score, title_group)
           values ($1, $2, $3, $4, 'candidate', $5, $6) on conflict (run_id, person_id) do nothing`,
          [ctx.run.id, ctx.userId, person.id, company.domain, verdict.score, verdict.group],
        );
        if (inserted.rowCount) kept++;
      }
    }

    await db.query("update run_companies set people_done = true where run_id = $1 and domain = $2", [ctx.run.id, company.domain]);
    delete ctx.state[triedKey];
    await ctx.progress();
    if (ctx.timeUp()) return "more";
  }

  const n = (await db.query<{ n: number }>("select count(*)::int as n from run_contacts where run_id = $1", [ctx.run.id])).rows[0].n;
  const droppedTitles = Number(ctx.state.droppedTitles ?? 0);
  const droppedLocation = Number(ctx.state.droppedLocation ?? 0);
  await ctx.log(
    n ? "info" : "warn",
    `Found ${n} recruiter${n === 1 ? "" : "s"} matching the plan.` +
      (droppedTitles ? ` Left out ${droppedTitles} search result${droppedTitles === 1 ? "" : "s"} whose title was off-target (other functions, interns, non-recruiters).` : "") +
      (droppedLocation ? ` Left out ${droppedLocation} outside your locations.` : ""),
  );
  return "done";
}

type ContactRow = { id: string; person_id: string; company_domain: string; title_score: number; forced: boolean };

/** Stage E: check every candidate against the Already Contacted list, then choose who to look up. */
export async function stageSelect(ctx: RunCtx): Promise<StageResult> {
  const { plan, db } = ctx;
  const index = await ctx.contacted();

  // People found in any earlier run, for "Find more".
  const foundBefore = new Map<string, string>();
  if (ctx.run.find_more) {
    const rows = (
      await db.query<{ person_id: string; plan_name: string; created_at: Date }>(
        `select rc.person_id, r.plan_name, r.created_at from run_contacts rc join runs r on r.id = rc.run_id
         where rc.user_id = $1 and rc.run_id <> $2 and rc.status in ('found', 'no_email', 'removed') order by r.created_at`,
        [ctx.userId, ctx.run.id],
      )
    ).rows;
    for (const r of rows) foundBefore.set(r.person_id, `Already found in an earlier run ("${r.plan_name}").`);
  }

  for (;;) {
    const batch = (await db.query<ContactRow>("select id, person_id, company_domain, title_score, forced from run_contacts where run_id = $1 and status = 'candidate' limit 200", [ctx.run.id])).rows;
    if (!batch.length) break;
    for (const c of batch) {
      const person = (await getPerson(db, c.person_id)) as PersonRow;
      const hit = matchContacted(index, {
        email: person.email,
        linkedinUrl: person.linkedin_url,
        firstName: person.first_name,
        lastName: person.last_name,
        lastObf: person.last_obf,
        companyDomain: c.company_domain,
      });
      if (hit) {
        await db.query(
          "update run_contacts set status = 'skipped', skip_stage = 'E', skip_type = $2, skip_reason = $3, matched_entry = $4, can_include = $5 where id = $1",
          [c.id, hit.type, hit.reason, hit.entry, hit.canInclude],
        );
      } else if (foundBefore.has(c.person_id)) {
        await db.query("update run_contacts set status = 'skipped', skip_stage = 'E', skip_type = 'found_before', skip_reason = $2, can_include = false where id = $1", [c.id, foundBefore.get(c.person_id)]);
      } else {
        await db.query("update run_contacts set status = 'reserve' where id = $1", [c.id]);
      }
    }
    if (ctx.timeUp()) return "more";
  }

  const picked = await selectForLookup(ctx);
  const skipped = (await db.query<{ n: number }>("select count(*)::int as n from run_contacts where run_id = $1 and status = 'skipped' and skip_type <> 'found_before'", [ctx.run.id])).rows[0].n;
  const before = (await db.query<{ n: number }>("select count(*)::int as n from run_contacts where run_id = $1 and status = 'skipped' and skip_type = 'found_before'", [ctx.run.id])).rows[0].n;
  await ctx.log(
    "info",
    `Already Contacted check before spending credits: ${skipped} ${skipped === 1 ? "person" : "people"} skipped.` +
      (before ? ` ${before} more skipped because an earlier run already found them.` : "") +
      ` ${picked} chosen for an email lookup (target ${plan.targetContacts}, max ${plan.maxPerCompany} per company).`,
  );
  return "done";
}

/**
 * Promote reserves to "selected" until the target is met: best title first, taking turns
 * across companies, never more than the per-company cap. Returns how many were promoted.
 */
export async function selectForLookup(ctx: RunCtx, limit?: number): Promise<number> {
  const { plan, db } = ctx;
  const rows = (
    await db.query<{ id: string; company_domain: string; status: string; title_score: number; order_idx: number; kind: string }>(
      `select rc.id, rc.company_domain, rc.status, rc.title_score, coalesce(c.order_idx, 0) as order_idx, p.kind
       from run_contacts rc
       join people p on p.id = rc.person_id
       left join run_companies c on c.run_id = rc.run_id and c.domain = rc.company_domain
       where rc.run_id = $1 and rc.status in ('reserve', 'selected', 'waiting', 'found') and coalesce(c.status, 'active') = 'active'
       order by coalesce(c.order_idx, 0), rc.title_score desc, rc.created_at`,
      [ctx.run.id],
    )
  ).rows.filter((r) => r.kind === "person");

  const perCompany = new Map<string, { active: number; reserves: string[] }>();
  let active = 0;
  for (const r of rows) {
    const slot = perCompany.get(r.company_domain) ?? { active: 0, reserves: [] };
    if (r.status === "reserve") slot.reserves.push(r.id);
    else {
      slot.active++;
      active++;
    }
    perCompany.set(r.company_domain, slot);
  }

  let room = Math.max(0, plan.targetContacts - active);
  if (limit !== undefined) room = Math.min(room, limit);
  const chosen: string[] = [];
  // Round-robin: one more person per company per pass, so companies are covered evenly.
  while (room > 0) {
    let progressed = false;
    for (const slot of perCompany.values()) {
      if (room <= 0) break;
      if (slot.active >= plan.maxPerCompany || !slot.reserves.length) continue;
      chosen.push(slot.reserves.shift()!);
      slot.active++;
      room--;
      progressed = true;
    }
    if (!progressed) break;
  }
  if (chosen.length) await db.query("update run_contacts set status = 'selected' where id = any($1::uuid[])", [chosen]);
  return chosen.length;
}
