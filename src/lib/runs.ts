/**
 * Run lifecycle as seen by the API: draft plan -> cost check -> confirm -> background job
 * -> results. Every function takes the user id and filters on it.
 */
import type { User } from "./auth";
import { addEntries } from "./contacted/store";
import { getDb, j } from "./db";
import { env } from "./env";
import { HttpError } from "./errors";
import { estimateRun, type Estimate, type ProviderSnapshot } from "./estimate";
import { h1bDatasetLoaded } from "./h1b";
import { getLlm } from "./llm";
import { cleanPlanName, parseRequest } from "./plan/parse";
import { PlanSchema, SOURCE_IDS, type Plan, type SourceId } from "./plan/schema";
import { ADAPTERS } from "./providers";
import { connectedSources, fetchCredits, getSettings, listProviders } from "./providers/keys";
import { refreshCounts, type RunRow } from "./pipeline/context";
import { kickRun } from "./pipeline/runner";

export type RunSummary = {
  id: string;
  requestText: string;
  planName: string;
  planNotes: string[];
  plan: Plan;
  status: RunRow["status"];
  stage: string | null;
  findMore: boolean;
  parentRunId: string | null;
  estimate: Estimate | null;
  caps: Record<string, number>;
  spent: Record<string, number>;
  counts: Record<string, number>;
  disabled: Record<string, string>;
  error: string | null;
  isDemo: boolean;
  cancelRequested: boolean;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
};

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

async function spentFor(runId: string): Promise<Record<string, number>> {
  const db = await getDb();
  const rows = (await db.query<{ provider: string; total: number }>("select provider, sum(credits)::float8 as total from credit_ledger where run_id = $1 group by provider", [runId])).rows;
  return Object.fromEntries(rows.map((r) => [r.provider, Math.round(Number(r.total) * 100) / 100]));
}

export async function toSummary(run: RunRow): Promise<RunSummary> {
  return {
    id: run.id,
    requestText: run.request_text,
    planName: run.plan_name,
    planNotes: run.plan_notes ?? [],
    plan: PlanSchema.parse(run.plan),
    status: run.status,
    stage: run.stage,
    findMore: run.find_more,
    parentRunId: run.parent_run_id,
    estimate: (run.estimate as Estimate | null) ?? null,
    caps: run.caps ?? {},
    spent: run.status === "draft" ? {} : await spentFor(run.id),
    counts: run.counts ?? {},
    disabled: run.disabled ?? {},
    error: run.error,
    isDemo: run.is_demo,
    cancelRequested: run.cancel_requested,
    createdAt: iso(run.created_at)!,
    startedAt: iso(run.started_at),
    finishedAt: iso(run.finished_at),
  };
}

export async function requireRun(userId: string, runId: string): Promise<RunRow> {
  if (!/^[0-9a-f-]{36}$/i.test(runId)) throw new HttpError(404, "Run not found.");
  const db = await getDb();
  const run = (await db.query<RunRow>("select * from runs where id = $1 and user_id = $2", [runId, userId])).rows[0];
  if (!run) throw new HttpError(404, "Run not found.");
  return run;
}

/** Step 3 -> 4: read the request and store the resulting plan as a draft. Nothing is searched yet. */
export async function createDraftRun(user: User, requestText: string): Promise<RunRow> {
  const text = requestText.trim();
  if (text.length < 8) throw new HttpError(400, "Describe who you are looking for in a sentence or two.");
  if (text.length > 4000) throw new HttpError(400, "That request is too long. Keep it under 4,000 characters.");
  const settings = await getSettings(user.id);
  const order = await connectedSources(user.id);
  const llm = await getLlm(user.id).catch(() => null);
  const parsed = await parseRequest(text, llm, { sourceOrder: order, verifyEmails: settings.verifyEmails, skipContactedCompanies: settings.skipContactedCompanies });
  const db = await getDb();
  const r = await db.query<RunRow>(
    `insert into runs (user_id, request_text, plan, plan_name, plan_notes, status, is_demo)
     values ($1, $2, $3::jsonb, $4, $5::jsonb, 'draft', $6) returning *`,
    [user.id, text, j(parsed.plan), parsed.plan.name, j(parsed.notes), env.demoMode],
  );
  return r.rows[0];
}

export async function listRuns(userId: string): Promise<Array<Omit<RunSummary, "plan" | "estimate" | "planNotes" | "disabled">>> {
  const db = await getDb();
  const rows = (await db.query<RunRow>("select * from runs where user_id = $1 order by created_at desc limit 200", [userId])).rows;
  return rows.map((run) => ({
    id: run.id,
    requestText: run.request_text,
    planName: run.plan_name,
    status: run.status,
    stage: run.stage,
    findMore: run.find_more,
    parentRunId: run.parent_run_id,
    caps: run.caps ?? {},
    spent: {},
    counts: run.counts ?? {},
    error: run.error,
    isDemo: run.is_demo,
    cancelRequested: run.cancel_requested,
    createdAt: iso(run.created_at)!,
    startedAt: iso(run.started_at),
    finishedAt: iso(run.finished_at),
  }));
}

/** Save edits to the plan form. Only possible before the run has been confirmed. */
export async function updatePlan(userId: string, runId: string, input: unknown): Promise<RunRow> {
  const run = await requireRun(userId, runId);
  if (run.status !== "draft") throw new HttpError(409, "This run has already started, so its plan can no longer be changed. Use \"Find more\" or start a new search.");
  const plan = PlanSchema.parse(input);
  plan.name = cleanPlanName(plan.name);
  plan.sources.order = [...new Set(plan.sources.order)].filter((id) => (SOURCE_IDS as readonly string[]).includes(id));
  const db = await getDb();
  return (await db.query<RunRow>("update runs set plan = $3::jsonb, plan_name = $4, estimate = null where id = $1 and user_id = $2 returning *", [runId, userId, j(plan), plan.name])).rows[0];
}

/** Step 5: the cost check. Reads live credit balances (free calls) and stores the estimate with the run. */
export async function estimateDraft(userId: string, runId: string): Promise<{ run: RunRow; estimate: Estimate }> {
  const run = await requireRun(userId, runId);
  if (run.status !== "draft") throw new HttpError(409, "This run has already started.");
  const plan = PlanSchema.parse(run.plan);
  const db = await getDb();
  const states = await listProviders(userId);
  const connected = states.filter((s) => s.connected && (SOURCE_IDS as readonly string[]).includes(s.id)).map((s) => s.id as SourceId);
  const live = await fetchCredits(userId, connected.filter((id) => plan.sources.order.includes(id)));
  const snapshots: ProviderSnapshot[] = states
    .filter((s) => (SOURCE_IDS as readonly string[]).includes(s.id))
    .map((s) => ({ id: s.id as SourceId, connected: s.connected, capabilityStatus: s.capabilityStatus, credits: live[s.id as SourceId] ?? s.credits }));
  const hasAi = Boolean(await getLlm(userId).catch(() => null));
  const estimate = estimateRun(plan, snapshots, { hasAi, h1bLoaded: await h1bDatasetLoaded(db) });
  const updated = (await db.query<RunRow>("update runs set estimate = $3::jsonb where id = $1 and user_id = $2 returning *", [runId, userId, j(estimate)])).rows[0];
  return { run: updated, estimate };
}

/**
 * The user clicked Confirm. Until this point nothing that can cost credits has run.
 * `caps` are the hard per-source limits for this run, as shown and edited in the cost check.
 */
export async function confirmRun(userId: string, runId: string, capsInput: Record<string, unknown>): Promise<RunRow> {
  const run = await requireRun(userId, runId);
  if (run.status !== "draft") throw new HttpError(409, "This run has already been started.");
  const estimate = run.estimate as Estimate | null;
  if (!estimate) throw new HttpError(409, "Review the cost check before starting.");
  if (estimate.blockers?.length) throw new HttpError(409, estimate.blockers[0]);
  if (env.runnerProblem) throw new HttpError(503, env.runnerProblem);

  const plan = PlanSchema.parse(run.plan);
  const caps: Record<string, number> = {};
  for (const id of plan.sources.order) {
    const raw = Number(capsInput?.[id]);
    const suggested = estimate.providers.find((p) => p.provider === id)?.suggestedCap ?? 0;
    const cap = Number.isFinite(raw) ? raw : suggested;
    if (cap < 0 || cap > 100_000) throw new HttpError(400, `The cap for ${ADAPTERS[id].meta.label} must be between 0 and 100,000.`);
    caps[id] = Math.round(cap * 2) / 2;
  }
  const db = await getDb();
  const started = (
    await db.query<RunRow>(
      "update runs set status = 'queued', stage = 'companies', caps = $3::jsonb, counts = '{}'::jsonb, error = null where id = $1 and user_id = $2 and status = 'draft' returning *",
      [runId, userId, j(caps)],
    )
  ).rows[0];
  if (!started) throw new HttpError(409, "This run has already been started.");
  const capText = Object.entries(caps).map(([id, cap]) => `${ADAPTERS[id as SourceId].meta.label} ${cap}`).join(", ");
  await db.query("insert into run_logs (run_id, level, stage, message) values ($1, 'info', 'companies', $2)", [runId, `Confirmed. Hard credit caps for this run: ${capText || "none"}.`]);
  await kickRun(runId);
  return started;
}

export async function cancelRun(userId: string, runId: string): Promise<RunRow> {
  const run = await requireRun(userId, runId);
  if (!["queued", "running"].includes(run.status)) return run;
  const db = await getDb();
  await db.query("update runs set cancel_requested = true where id = $1 and user_id = $2", [runId, userId]);
  // If no step is working on it right now, stop it here; otherwise the running step stops it.
  const stopped = await db.query(
    "update runs set status = 'cancelled', finished_at = now(), lease_until = null where id = $1 and user_id = $2 and status in ('queued', 'running') and (lease_until is null or lease_until < now())",
    [runId, userId],
  );
  if (stopped.rowCount) {
    await db.query("insert into run_logs (run_id, level, stage, message) values ($1, 'warn', $2, 'Cancelled. Results found so far are kept.')", [runId, run.stage]);
    await refreshCounts(db, runId);
  }
  return requireRun(userId, runId);
}

/** Deletes the run, its results and its log. Contacts stay in the cache until deleted themselves. */
export async function deleteRun(userId: string, runId: string): Promise<void> {
  const run = await requireRun(userId, runId);
  if (["queued", "running"].includes(run.status)) throw new HttpError(409, "Cancel the run before deleting it.");
  const db = await getDb();
  await db.query("delete from runs where id = $1 and user_id = $2", [runId, userId]);
}

/**
 * "Find more": the same plan again, as a new draft, skipping everyone any earlier run found.
 * It still goes through the cost check and needs its own confirmation.
 */
export async function findMore(userId: string, runId: string): Promise<RunRow> {
  const run = await requireRun(userId, runId);
  if (run.status === "draft") throw new HttpError(409, "Run this search first.");
  const plan = PlanSchema.parse(run.plan);
  // Keep the plan's source order, minus sources that have since been disconnected.
  const connected = await connectedSources(userId);
  const kept = plan.sources.order.filter((id) => connected.includes(id));
  plan.sources.order = kept.length ? kept : connected;
  const db = await getDb();
  return (
    await db.query<RunRow>(
      `insert into runs (user_id, request_text, plan, plan_name, plan_notes, status, find_more, parent_run_id, is_demo)
       values ($1, $2, $3::jsonb, $4, $5::jsonb, 'draft', true, $6, $7) returning *`,
      [userId, run.request_text, j(plan), run.plan_name, j(["Find more: people found in any earlier run are skipped, and so is everyone on your Already Contacted list."]), run.parent_run_id ?? run.id, env.demoMode],
    )
  ).rows[0];
}

export type ContactView = {
  id: string;
  personId: string;
  status: string;
  kind: string;
  name: string;
  title: string | null;
  company: string;
  companyDomain: string;
  email: string | null;
  emailCheck: string | null;
  emailFlags: string[];
  emailSource: string | null;
  verifySource: string | null;
  location: string | null;
  country: string | null;
  fit: string | null;
  fitReason: string | null;
  fitSource: string | null;
  sponsorship: string | null;
  sponsorshipEvidence: string | null;
  linkedin: string | null;
  outreachStatus: string;
  dateEmailed: string | null;
  notes: string | null;
  noEmailReason: string | null;
  skipStage: string | null;
  skipType: string | null;
  skipReason: string | null;
  matchedEntry: string | null;
  canInclude: boolean;
  forced: boolean;
  titleScore: number;
};

const FIT_ORDER: Record<string, number> = { High: 0, Medium: 1, Low: 2 };

/** All contacts of a run, sorted the way the workbook is: by fit, then company. */
export async function runContacts(userId: string, runId: string): Promise<ContactView[]> {
  await requireRun(userId, runId);
  const db = await getDb();
  const rows = (
    await db.query(
      `select rc.id, rc.person_id, rc.status, rc.company_domain, rc.fit, rc.fit_reason, rc.fit_source, rc.sponsorship_label, rc.outreach_status,
              rc.date_emailed, rc.notes, rc.no_email_reason, rc.skip_stage, rc.skip_type, rc.skip_reason, rc.matched_entry, rc.can_include,
              rc.forced, rc.title_score,
              p.kind, p.full_name, p.title, p.company_name, p.email, p.email_check, p.email_flags, p.email_source, p.verify_source,
              p.location, p.country, p.linkedin_url,
              c.name as run_company_name, c.hq_country, c.sponsorship_label as company_label, c.sponsorship_evidence
       from run_contacts rc
       join people p on p.id = rc.person_id
       left join run_companies c on c.run_id = rc.run_id and c.domain = rc.company_domain
       where rc.run_id = $1 and rc.user_id = $2`,
      [runId, userId],
    )
  ).rows;
  const out: ContactView[] = rows.map((r) => ({
    id: r.id,
    personId: r.person_id,
    status: r.status,
    kind: r.kind,
    name: r.full_name ?? "(name not known)",
    title: r.title,
    company: r.run_company_name ?? r.company_name ?? r.company_domain,
    companyDomain: r.company_domain,
    email: r.email,
    emailCheck: r.email_check,
    emailFlags: r.email_flags ?? [],
    emailSource: r.email_source,
    verifySource: r.verify_source,
    location: r.location,
    // When a source gives no location for the person, fall back to nothing rather than guess.
    country: r.country,
    fit: r.fit,
    fitReason: r.fit_reason,
    fitSource: r.fit_source,
    sponsorship: r.sponsorship_label ?? r.company_label,
    sponsorshipEvidence: r.sponsorship_evidence,
    linkedin: r.linkedin_url,
    outreachStatus: r.outreach_status,
    dateEmailed: r.date_emailed,
    notes: r.notes,
    noEmailReason: r.no_email_reason,
    skipStage: r.skip_stage,
    skipType: r.skip_type,
    skipReason: r.skip_reason,
    matchedEntry: r.matched_entry,
    canInclude: r.can_include,
    forced: r.forced,
    titleScore: r.title_score,
  }));
  out.sort((a, b) => (FIT_ORDER[a.fit ?? ""] ?? 3) - (FIT_ORDER[b.fit ?? ""] ?? 3) || a.company.localeCompare(b.company) || b.titleScore - a.titleScore || a.name.localeCompare(b.name));
  return out;
}

export type CompanyView = {
  domain: string;
  name: string;
  hqCountry: string | null;
  headcount: number | null;
  industry: string | null;
  companyType: string | null;
  source: string | null;
  status: string;
  excludeReason: string | null;
  sponsorship: string | null;
  sponsorshipEvidence: string | null;
  withEmail: number;
  withoutEmail: number;
};

export async function runCompanies(userId: string, runId: string): Promise<CompanyView[]> {
  await requireRun(userId, runId);
  const db = await getDb();
  const rows = (
    await db.query(
      `select c.domain, c.name, c.hq_country, c.headcount, c.industry, c.company_type, c.source, c.status, c.exclude_reason,
              c.sponsorship_label, c.sponsorship_evidence,
              (select count(*)::int from run_contacts rc where rc.run_id = c.run_id and rc.company_domain = c.domain and rc.status = 'found') as with_email,
              (select count(*)::int from run_contacts rc where rc.run_id = c.run_id and rc.company_domain = c.domain and rc.status = 'no_email') as without_email
       from run_companies c join runs r on r.id = c.run_id
       where c.run_id = $1 and r.user_id = $2 order by c.name`,
      [runId, userId],
    )
  ).rows;
  return rows.map((r) => ({
    domain: r.domain,
    name: r.name,
    hqCountry: r.hq_country,
    headcount: r.headcount,
    industry: r.industry,
    companyType: r.company_type,
    source: r.source,
    status: r.status,
    excludeReason: r.exclude_reason,
    sponsorship: r.sponsorship_label,
    sponsorshipEvidence: r.sponsorship_evidence,
    withEmail: r.with_email,
    withoutEmail: r.without_email,
  }));
}

export async function runLogs(userId: string, runId: string, limit = 200): Promise<Array<{ id: number; level: string; stage: string | null; message: string; at: string }>> {
  await requireRun(userId, runId);
  const db = await getDb();
  const rows = (await db.query("select id, level, stage, message, created_at from run_logs where run_id = $1 order by id desc limit $2", [runId, limit])).rows;
  return rows.reverse().map((r) => ({ id: Number(r.id), level: r.level, stage: r.stage, message: r.message, at: new Date(r.created_at).toISOString() }));
}

export const OUTREACH_STATUSES = ["Not contacted", "Emailed", "Follow-up sent", "Replied", "Interview", "Not interested", "Bounced"] as const;

async function ownContacts(userId: string, runId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  if (ids.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) throw new HttpError(400, "Invalid contact id.");
  const db = await getDb();
  return (await db.query<{ id: string }>("select id from run_contacts where run_id = $1 and user_id = $2 and id = any($3::uuid[])", [runId, userId, ids])).rows.map((r) => r.id);
}

/** Hide people from this run's results and exports. They stay known, so "Find more" will not bring them back. */
export async function removeContacts(userId: string, runId: string, ids: string[]): Promise<number> {
  const own = await ownContacts(userId, runId, ids);
  if (!own.length) return 0;
  const db = await getDb();
  const r = await db.query("update run_contacts set status = 'removed' where id = any($1::uuid[]) and status in ('found', 'no_email')", [own]);
  await refreshCounts(db, runId);
  return r.rowCount;
}

/** Delete people's stored details entirely (from every run and from the cache). */
export async function deletePeople(userId: string, runId: string, ids: string[]): Promise<number> {
  const own = await ownContacts(userId, runId, ids);
  if (!own.length) return 0;
  const db = await getDb();
  const r = await db.query("delete from people where user_id = $1 and id in (select person_id from run_contacts where id = any($2::uuid[]))", [userId, own]);
  await refreshCounts(db, runId);
  return r.rowCount;
}

/** "Mark as Emailed": add the selected people to the Already Contacted list and update their status. */
export async function markEmailed(userId: string, runId: string, ids: string[], localDate?: string): Promise<{ added: number; existing: number }> {
  const run = await requireRun(userId, runId);
  const own = await ownContacts(userId, runId, ids);
  if (!own.length) return { added: 0, existing: 0 };
  const db = await getDb();
  const rows = (
    await db.query(
      `select p.email, p.full_name, p.company_name, p.linkedin_url, p.last_name
       from run_contacts rc join people p on p.id = rc.person_id where rc.id = any($1::uuid[]) and p.email is not null`,
      [own],
    )
  ).rows;
  const result = await addEntries(
    userId,
    rows.map((r) => ({ email: r.email, name: r.last_name ? r.full_name : null, company: r.company_name, linkedinUrl: r.linkedin_url })),
    "marked",
    run.plan_name,
  );
  const today = localDate && /^\d{4}-\d{2}-\d{2}$/.test(localDate) ? localDate : new Date().toISOString().slice(0, 10);
  await db.query(
    `update run_contacts set outreach_status = case when outreach_status = 'Not contacted' then 'Emailed' else outreach_status end,
       date_emailed = coalesce(date_emailed, $2) where id = any($1::uuid[])`,
    [own, today],
  );
  return result;
}

export async function updateContact(userId: string, runId: string, id: string, patch: { outreachStatus?: string; notes?: string; dateEmailed?: string | null }): Promise<void> {
  const own = await ownContacts(userId, runId, [id]);
  if (!own.length) throw new HttpError(404, "Contact not found.");
  if (patch.outreachStatus !== undefined && !(OUTREACH_STATUSES as readonly string[]).includes(patch.outreachStatus)) throw new HttpError(400, "Unknown outreach status.");
  if (patch.dateEmailed && !/^\d{4}-\d{2}-\d{2}$/.test(patch.dateEmailed)) throw new HttpError(400, "Dates must look like 2026-12-31.");
  const db = await getDb();
  await db.query(
    `update run_contacts set outreach_status = coalesce($2, outreach_status), notes = case when $3::boolean then $4 else notes end,
       date_emailed = case when $5::boolean then $6 else date_emailed end where id = $1`,
    [id, patch.outreachStatus ?? null, patch.notes !== undefined, (patch.notes ?? "").slice(0, 2000) || null, patch.dateEmailed !== undefined, patch.dateEmailed ?? null],
  );
}

/** What "Include anyway" would add to the caps, for the confirmation dialog. */
export async function includeAnywayCost(userId: string, runId: string, count: number): Promise<{ lines: Array<{ provider: SourceId; label: string; credits: number }>; }> {
  const run = await requireRun(userId, runId);
  const plan = PlanSchema.parse(run.plan);
  const connected = new Set(await connectedSources(userId));
  const order = plan.sources.order.filter((id) => connected.has(id));
  const lines: Array<{ provider: SourceId; label: string; credits: number }> = [];
  const emailSrc = order.find((id) => ADAPTERS[id].meta.capabilities.includes("email") && !run.disabled?.[`${id}:email`] && !run.disabled?.[`${id}:*`]);
  if (emailSrc) lines.push({ provider: emailSrc, label: ADAPTERS[emailSrc].meta.label, credits: count * (ADAPTERS[emailSrc].meta.maxCost.email ?? 1) });
  const verifier = plan.sources.verify ? order.find((id) => ADAPTERS[id].meta.capabilities.includes("verify")) : undefined;
  if (verifier) {
    const cost = count * (ADAPTERS[verifier].meta.maxCost.verify ?? 0.5);
    const existing = lines.find((l) => l.provider === verifier);
    if (existing) existing.credits += cost;
    else lines.push({ provider: verifier, label: ADAPTERS[verifier].meta.label, credits: cost });
  }
  return { lines };
}

/**
 * "Include anyway" for people skipped on a pattern or partial-name match. The user has
 * confirmed the extra credits shown by includeAnywayCost; the caps are raised by exactly
 * that much and the run resumes from the email stage for those people only.
 */
export async function includeAnyway(userId: string, runId: string, ids: string[]): Promise<number> {
  const run = await requireRun(userId, runId);
  if (["queued", "running"].includes(run.status)) throw new HttpError(409, "Wait for the run to finish first.");
  if (run.status === "draft") throw new HttpError(409, "This run has not started.");
  const own = await ownContacts(userId, runId, ids);
  const db = await getDb();
  const eligible = (await db.query<{ id: string }>("select id from run_contacts where id = any($1::uuid[]) and status = 'skipped' and can_include = true", [own])).rows.map((r) => r.id);
  if (!eligible.length) throw new HttpError(400, "None of the selected people can be included. Exact matches with your Already Contacted list are always skipped.");
  const { lines } = await includeAnywayCost(userId, runId, eligible.length);
  const caps = { ...(run.caps ?? {}) };
  for (const l of lines) caps[l.provider] = (caps[l.provider] ?? 0) + l.credits;
  await db.query("update run_contacts set status = 'selected', forced = true, can_include = false, skip_stage = null, skip_type = null, skip_reason = null, matched_entry = null, checked = false where id = any($1::uuid[])", [eligible]);
  const state = { ...(run.state ?? {}), finalCheckDone: false, verifyLoops: 0 };
  await db.query(
    "update runs set status = 'queued', stage = 'emails', caps = $3::jsonb, state = $4::jsonb, finished_at = null, cancel_requested = false, error = null where id = $1 and user_id = $2",
    [runId, userId, j(caps), j(state)],
  );
  await db.query("insert into run_logs (run_id, level, stage, message) values ($1, 'info', 'emails', $2)", [
    runId,
    `Including ${eligible.length} skipped ${eligible.length === 1 ? "person" : "people"} at your request. Caps raised by: ${lines.map((l) => `${l.label} +${l.credits}`).join(", ") || "nothing"}.`,
  ]);
  await kickRun(runId);
  return eligible.length;
}
