/**
 * Stage F: the email waterfall. For each chosen person, sources are asked in the user's
 * order and the first usable address wins. Its source is always recorded.
 *
 * Money rules applied here:
 *   - a person who already has an address in the cache costs nothing;
 *   - a source that was already asked about a person is not asked (and paid) again;
 *   - the cap is checked before every lookup;
 *   - as soon as a lookup reveals who someone is, they are checked against the Already
 *     Contacted list again before anything more is spent on them.
 */
import { matchContacted, type ContactedIndex } from "../contacted/match";
import { randomToken } from "../crypto";
import { j } from "../db";
import { normalizeEmail, WEBMAIL_DOMAINS } from "../normalize";
import { alreadyAttempted, applyRevealed, getPerson, recordAttempt, setPersonEmail, upsertPersonFromHit, type PersonRow } from "../people";
import type { SourceId } from "../plan/schema";
import type { EmailLookup, EmailResult } from "../providers/types";
import type { RunCtx, StageResult } from "./context";
import { selectForLookup } from "./people";

type Contact = { id: string; person_id: string; company_domain: string; forced: boolean };

const CALLBACK_TIMEOUT_MS = 4 * 60_000;

function lookupFor(person: PersonRow, domain: string, provider: string): EmailLookup {
  return {
    providerPersonId: person.provider_ids?.[provider] ?? null,
    firstName: person.first_name,
    lastName: person.last_name,
    fullName: person.last_name ? person.full_name : null,
    linkedinUrl: person.linkedin_url,
    companyName: person.company_name,
    companyDomain: domain,
  };
}

/** A work address we may store, or null (personal webmail is never kept). */
function workEmail(raw: string | null | undefined): { email: string | null; personalOnly: boolean } {
  const email = normalizeEmail(raw ?? null);
  if (!email) return { email: null, personalOnly: false };
  if (WEBMAIL_DOMAINS.has(email.slice(email.lastIndexOf("@") + 1))) return { email: null, personalOnly: true };
  return { email, personalOnly: false };
}

async function markSkipped(ctx: RunCtx, c: Contact, hit: NonNullable<ReturnType<typeof matchContacted>>): Promise<void> {
  await ctx.db.query(
    "update run_contacts set status = 'skipped', skip_stage = 'G', skip_type = $2, skip_reason = $3, matched_entry = $4, can_include = $5 where id = $1",
    [c.id, hit.type, hit.reason, hit.entry, hit.canInclude && !c.forced],
  );
}

/** The person has an address: one last exact check against the list, then they are a result. */
async function finishFound(ctx: RunCtx, c: Contact, person: PersonRow, index: ContactedIndex): Promise<"found" | "skipped"> {
  const hit = matchContacted(index, { email: person.email, linkedinUrl: person.linkedin_url, firstName: person.first_name, lastName: person.last_name, companyDomain: c.company_domain }, { exactOnly: true });
  if (hit) {
    await markSkipped(ctx, c, hit);
    return "skipped";
  }
  await ctx.db.query("update run_contacts set status = 'found', no_email_reason = null where id = $1", [c.id]);
  return "found";
}

/** "No work email on file." -> "no work email on file", to follow "Apollo.io: ". */
function phrase(reason: string): string {
  const s = reason.trim().replace(/\.$/, "");
  return s ? s[0].toLowerCase() + s.slice(1) : "no email";
}

/** Is there still a source that could be asked for an email within the caps? */
function canLookUp(ctx: RunCtx): boolean {
  return ctx.sources("email").some((id) => ctx.canSpend(id, ctx.adapter(id).meta.maxCost.email ?? 1));
}

async function markNoEmail(ctx: RunCtx, contactId: string, reason: string): Promise<void> {
  await ctx.db.query("update run_contacts set status = 'no_email', no_email_reason = $2 where id = $1", [contactId, reason.slice(0, 500)]);
}

export async function stageEmails(ctx: RunCtx): Promise<StageResult> {
  const { db } = ctx;
  const index = await ctx.contacted();
  await processCallbacks(ctx, index);

  for (;;) {
    if (ctx.timeUp()) return "more";
    await ctx.progress();
    const c = (
      await db.query<Contact>(
        `select rc.id, rc.person_id, rc.company_domain, rc.forced from run_contacts rc
         left join run_companies co on co.run_id = rc.run_id and co.domain = rc.company_domain
         where rc.run_id = $1 and rc.status = 'selected' order by coalesce(co.order_idx, 0), rc.title_score desc, rc.created_at limit 1`,
        [ctx.run.id],
      )
    ).rows[0];
    if (!c) {
      // Duplicates folded together during lookup can leave the run short of its target: top it up.
      if (canLookUp(ctx) && (await selectForLookup(ctx)) > 0) continue;
      break;
    }
    let person = (await getPerson(db, c.person_id)) as PersonRow;

    if (person.email) {
      // Already known (cache, or the search returned it). No lookup, no cost.
      if ((await finishFound(ctx, c, person, index)) === "skipped") await selectForLookup(ctx, 1);
      continue;
    }

    const reasons: string[] = [];
    let asked = false;
    let capped = false;
    let outcome: "found" | "skipped" | "none" = "none";
    let waitMs: number | undefined;

    for (const id of ctx.sources("email")) {
      const adapter = ctx.adapter(id);
      if (adapter.submitEmailBatch) continue; // callback-based sources are tried last, below
      if (!adapter.canFindEmail?.(lookupFor(person, c.company_domain, id))) continue;
      if (alreadyAttempted(person, id)) {
        reasons.push(`${adapter.meta.label}: asked before, no email`);
        continue;
      }
      if (!ctx.canSpend(id, adapter.meta.maxCost.email ?? 1)) {
        await ctx.capReached(id, "email lookups");
        capped = true;
        continue;
      }
      const lookup = lookupFor(person, c.company_domain, id);
      const out = await ctx.call(id, "email", (a, p) => a.findEmail!(p, lookup));
      if (!out.ok) {
        if (out.waitMs) {
          waitMs = out.waitMs;
          break;
        }
        continue;
      }
      asked = true;
      const res: EmailResult = out.value;
      await ctx.spend(id, "email", res.creditsUsed, { personId: person.id, detail: c.company_domain });
      if (res.person) person = await applyRevealed(db, ctx.userId, person, id, res.person);

      const { email, personalOnly } = workEmail(res.email);
      // Now that we know who this is, check the list again before spending anything more.
      const hit = matchContacted(
        index,
        { email, linkedinUrl: person.linkedin_url, firstName: person.first_name, lastName: person.last_name, companyDomain: c.company_domain },
        { exactOnly: c.forced },
      );
      if (hit) {
        await recordAttempt(db, person, id, email ? "found" : "none", res.reason);
        if (email) await setPersonEmail(db, person.id, { email, source: id, providerStatus: res.providerStatus ?? null, inferred: Boolean(res.inferred) });
        await markSkipped(ctx, c, hit);
        outcome = "skipped";
        break;
      }
      if (email) {
        person = await setPersonEmail(db, person.id, { email, source: id, providerStatus: res.providerStatus ?? null, inferred: Boolean(res.inferred) });
        await recordAttempt(db, person, id, "found");
        outcome = "found";
        break;
      }
      // applyRevealed may have merged in a twin who already had an address.
      if (person.email) {
        outcome = "found";
        break;
      }
      const why = phrase(personalOnly ? "only a personal address was available (not stored)" : (res.reason ?? "no email"));
      await recordAttempt(db, person, id, "none", why);
      reasons.push(`${adapter.meta.label}: ${why}`);
    }

    if (waitMs) return { waitMs };
    if (outcome === "found") {
      if ((await finishFound(ctx, c, person, index)) === "skipped") await selectForLookup(ctx, 1);
      continue;
    }
    if (outcome === "skipped") {
      await selectForLookup(ctx, 1);
      continue;
    }

    // Last resort: a source that answers later through a callback (SignalHire).
    const later = ctx.sources("email").find((id) => {
      const a = ctx.adapter(id);
      return Boolean(a.submitEmailBatch) && a.canFindEmail?.(lookupFor(person, c.company_domain, id)) && !alreadyAttempted(person, id) && ctx.canSpend(id, a.meta.maxCost.email ?? 1);
    });
    if (later) {
      const queue = (ctx.state.asyncQueue as Array<{ provider: string; contactId: string; personId: string; key: string; domain: string }> | undefined) ?? [];
      const key = person.linkedin_url ?? person.provider_ids?.[later] ?? "";
      queue.push({ provider: later, contactId: c.id, personId: person.id, key, domain: c.company_domain });
      ctx.state.asyncQueue = queue;
      await db.query("update run_contacts set status = 'waiting', no_email_reason = $2 where id = $1", [c.id, reasons.join("; ") || null]);
      // Set the credit aside now so the cap holds while the answer is pending.
      await ctx.spend(later, "email", ctx.adapter(later).meta.maxCost.email ?? 1, { personId: person.id, detail: "set aside for a pending lookup" });
      if (queue.length >= 100) await flushAsync(ctx);
      continue;
    }

    const reason = reasons.length
      ? reasons.join("; ")
      : capped
        ? "Credit cap reached before this person could be looked up."
        : "No connected source could look this person up.";
    await markNoEmail(ctx, c.id, capped && reasons.length ? `${reason}; credit cap reached on other sources.` : reason);
    // Replace them with the next-best person, unless no source can be asked any more.
    if (asked && canLookUp(ctx)) await selectForLookup(ctx, 1);
  }

  await flushAsync(ctx);

  // Wait for callback answers, but not for ever.
  const pending = (await db.query<{ id: string; created_at: Date; items: Array<{ contactId: string; personId: string }>; provider: string }>("select id, created_at, items, provider from provider_callbacks where run_id = $1 and status = 'pending'", [ctx.run.id])).rows;
  if (pending.length) {
    const fresh = pending.filter((p) => Date.now() - new Date(p.created_at).getTime() < CALLBACK_TIMEOUT_MS);
    for (const p of pending.filter((x) => !fresh.includes(x))) {
      await db.query("update provider_callbacks set status = 'expired' where id = $1", [p.id]);
      for (const item of p.items) await markNoEmail(ctx, item.contactId, "The source did not answer in time.");
      await ctx.refund(p.provider as SourceId, p.items.length * (ctx.adapter(p.provider as SourceId).meta.maxCost.email ?? 1), "pending lookups that never answered");
      await ctx.log("warn", `${ctx.adapter(p.provider as SourceId).meta.label} did not send results for ${p.items.length} lookup${p.items.length === 1 ? "" : "s"} within ${CALLBACK_TIMEOUT_MS / 60_000} minutes.`);
    }
    if (fresh.length) return { waitMs: 5000 };
    return "more";
  }
  // Nothing is pending any more, so anyone still marked as waiting lost their lookup (e.g. a restart).
  await db.query("update run_contacts set status = 'no_email', no_email_reason = coalesce(no_email_reason || '; ', '') || 'The pending lookup was lost.' where run_id = $1 and status = 'waiting'", [ctx.run.id]);
  const stillSelected = (await db.query<{ n: number }>("select count(*)::int as n from run_contacts where run_id = $1 and status = 'selected'", [ctx.run.id])).rows[0].n;
  if (stillSelected) return "more";

  const found = (await db.query<{ n: number }>("select count(*)::int as n from run_contacts where run_id = $1 and status = 'found'", [ctx.run.id])).rows[0].n;
  const none = (await db.query<{ n: number }>("select count(*)::int as n from run_contacts where run_id = $1 and status = 'no_email'", [ctx.run.id])).rows[0].n;
  await ctx.log("info", `Email lookup finished: ${found} with an email, ${none} without.`);
  return "done";
}

/** Send queued lookups to a callback-based source. */
async function flushAsync(ctx: RunCtx): Promise<void> {
  const queue = (ctx.state.asyncQueue as Array<{ provider: string; contactId: string; personId: string; key: string; domain: string }> | undefined) ?? [];
  if (!queue.length) return;
  ctx.state.asyncQueue = [];
  const byProvider = new Map<string, typeof queue>();
  for (const q of queue) byProvider.set(q.provider, [...(byProvider.get(q.provider) ?? []), q]);

  for (const [provider, items] of byProvider) {
    const id = provider as SourceId;
    const token = randomToken();
    const row = (
      await ctx.db.query<{ id: string }>(
        "insert into provider_callbacks (user_id, run_id, provider, token, items) values ($1, $2, $3, $4, $5::jsonb) returning id",
        [ctx.userId, ctx.run.id, provider, token, j(items.map((i) => ({ item: i.key, contactId: i.contactId, personId: i.personId, domain: i.domain })))],
      )
    ).rows[0];
    const out = ctx.usable(id, "email")
      ? await ctx.call(id, "email", (a, p) => a.submitEmailBatch!(p, items.map((i) => ({ key: i.key, lookup: { companyDomain: i.domain } })), token))
      : ({ ok: false } as const);
    if (!out.ok) {
      await ctx.db.query("delete from provider_callbacks where id = $1", [row.id]);
      await ctx.refund(id, items.length * (ctx.adapter(id).meta.maxCost.email ?? 1), "lookups that could not be sent");
      for (const i of items) {
        const prior = (await ctx.db.query<{ no_email_reason: string | null }>("select no_email_reason from run_contacts where id = $1", [i.contactId])).rows[0]?.no_email_reason;
        await markNoEmail(ctx, i.contactId, [prior, `${ctx.adapter(id).meta.label}: could not be asked`].filter(Boolean).join("; "));
      }
      continue;
    }
    await ctx.db.query("update provider_callbacks set request_id = $2 where id = $1", [row.id, out.value.requestId]);
    await ctx.log("info", `Sent ${items.length} lookup${items.length === 1 ? "" : "s"} to ${ctx.adapter(id).meta.label}. Waiting for its answer.`);
  }
}

/** Apply answers that arrived through a webhook since the last step. */
async function processCallbacks(ctx: RunCtx, index: ContactedIndex): Promise<void> {
  const rows = (
    await ctx.db.query<{ id: string; provider: string; items: Array<{ item: string; contactId: string; personId: string; domain: string }>; payload: unknown }>(
      "select id, provider, items, payload from provider_callbacks where run_id = $1 and status = 'received'",
      [ctx.run.id],
    )
  ).rows;
  for (const row of rows) {
    const id = row.provider as SourceId;
    const adapter = ctx.adapter(id);
    const byItem = new Map(row.items.map((i) => [i.item, i]));
    const results = adapter.parseCallback?.(row.payload, (item) => byItem.get(item)?.domain ?? null) ?? [];
    const answered = new Set<string>();
    let used = 0;
    for (const r of results) {
      const item = byItem.get(r.item);
      if (!item) continue;
      answered.add(r.item);
      used += r.result.creditsUsed;
      const contact = (await ctx.db.query<Contact & { status: string; no_email_reason: string | null }>("select id, person_id, company_domain, forced, status, no_email_reason from run_contacts where id = $1", [item.contactId])).rows[0];
      if (!contact || contact.status !== "waiting") continue;
      let person = (await getPerson(ctx.db, contact.person_id)) as PersonRow;
      if (r.result.person) person = await applyRevealed(ctx.db, ctx.userId, person, id, r.result.person);
      const { email, personalOnly } = workEmail(r.result.email);
      if (email) {
        person = await setPersonEmail(ctx.db, person.id, { email, source: id, providerStatus: r.result.providerStatus ?? null, inferred: Boolean(r.result.inferred) });
        await recordAttempt(ctx.db, person, id, "found");
        if ((await finishFound(ctx, contact, person, index)) === "skipped") await selectForLookup(ctx, 1);
      } else {
        const why = phrase(personalOnly ? "only a personal address was available (not stored)" : (r.result.reason ?? "no email"));
        await recordAttempt(ctx.db, person, id, "none", why);
        await markNoEmail(ctx, contact.id, [contact.no_email_reason, `${adapter.meta.label}: ${why}`].filter(Boolean).join("; "));
        await selectForLookup(ctx, 1);
      }
    }
    for (const i of row.items) {
      if (!answered.has(i.item)) await markNoEmail(ctx, i.contactId, `${adapter.meta.label}: no answer for this person`);
    }
    // One credit was set aside per item; give back what the source did not charge.
    const reserved = row.items.length * (adapter.meta.maxCost.email ?? 1);
    if (reserved > used) await ctx.refund(id, reserved - used, "pending lookups that found nobody");
    await ctx.db.query("update provider_callbacks set status = 'processed' where id = $1", [row.id]);
  }
}

/** Optional: shared recruiting inboxes from company websites (Outscraper). Always labelled generic. */
export async function stageInboxes(ctx: RunCtx): Promise<StageResult> {
  const { db, plan } = ctx;
  if (!plan.sources.genericInboxes) return "done";
  const id: SourceId = "outscraper";
  if (!ctx.usable(id, "inbox")) {
    await ctx.logOnce("no-outscraper", "warn", "Shared inboxes were switched on, but Outscraper is not connected. Skipped.");
    return "done";
  }
  const index = await ctx.contacted();
  for (;;) {
    const company = (await db.query<{ domain: string; name: string }>("select domain, name from run_companies where run_id = $1 and status = 'active' and inbox_done = false order by order_idx limit 1", [ctx.run.id])).rows[0];
    if (!company) break;
    if (!ctx.canSpend(id, ctx.adapter(id).meta.maxCost.inbox ?? 1)) {
      await ctx.capReached(id, "inbox lookups");
      break;
    }
    const out = await ctx.call(id, "inbox", (a, p) => a.findInboxes!(p, company.domain));
    if (!out.ok) {
      if (out.waitMs) return { waitMs: out.waitMs };
      if (!ctx.usable(id, "inbox")) break;
    } else {
      await ctx.spend(id, "inbox", out.value.creditsUsed, { detail: company.domain });
      for (const inbox of out.value.inboxes.slice(0, 3)) {
        if (index.emails.has(inbox.email)) continue;
        const person = await upsertPersonFromHit(db, ctx.userId, id, { fullName: null, firstName: null, title: "Shared inbox", email: inbox.email, companyName: company.name }, company);
        await db.query("update people set kind = 'generic', full_name = $2, title = 'Shared inbox (not a person)' where id = $1", [person.id, inbox.label ?? "Recruiting inbox"]);
        if (!person.email) await setPersonEmail(db, person.id, { email: inbox.email, source: id, providerStatus: null, inferred: false });
        await db.query(
          `insert into run_contacts (run_id, user_id, person_id, company_domain, status, title_score, fit, fit_reason, fit_source)
           values ($1, $2, $3, $4, 'found', 0, 'Low', 'Shared inbox, not a named recruiter.', 'rules') on conflict (run_id, person_id) do nothing`,
          [ctx.run.id, ctx.userId, person.id, company.domain],
        );
      }
    }
    await db.query("update run_companies set inbox_done = true where run_id = $1 and domain = $2", [ctx.run.id, company.domain]);
    if (ctx.timeUp()) return "more";
  }
  return "done";
}
