/**
 * Stage A (build the company list) and stage B (US visa sponsorship labels).
 */
import { cacheGet, cacheKey, cachePut } from "../cache";
import { contactedDomains } from "../contacted/store";
import { j } from "../db";
import { companyLabel, employerBaseKey, employerKey, h1bDatasetLoaded, LABEL_VERIFY, LABEL_VERIFY_CANADA, lookupSponsor, type SponsorMatch } from "../h1b";
import { normalizeCountry, normalizeDomain, registrableDomain } from "../normalize";
import { COMPANY_TYPE_LABELS, type CompanyType } from "../plan/schema";
import type { CompanyHit, CompanyQuery, CompanySearchResult } from "../providers/types";
import type { RunCtx, StageResult } from "./context";

type Pending = CompanyHit & { source: string };

export async function stageCompanies(ctx: RunCtx): Promise<StageResult> {
  const { plan, db } = ctx;
  const max = plan.companies.maxCompanies;

  const existing = (await db.query<{ domain: string; status: string }>("select domain, status from run_companies where run_id = $1", [ctx.run.id])).rows;
  const seen = new Set(existing.map((r) => registrableDomain(r.domain)));
  let active = existing.filter((r) => r.status === "active").length;
  let orderIdx = existing.length;

  const excludeDomains = new Set<string>();
  const excludeNames = new Set<string>();
  for (const raw of plan.companies.exclude) {
    const d = raw.includes(".") && !raw.includes(" ") ? normalizeDomain(raw) : null;
    if (d) excludeDomains.add(registrableDomain(d));
    else {
      excludeNames.add(employerKey(raw));
      excludeNames.add(employerBaseKey(employerKey(raw)));
    }
  }
  const emailedDomains = plan.skipContactedCompanies ? await contactedDomains(ctx.userId, db) : new Set<string>();

  const add = async (hits: Pending[]): Promise<void> => {
    for (const h of hits) {
      const domain = normalizeDomain(h.domain);
      if (!domain) continue;
      const reg = registrableDomain(domain);
      if (seen.has(reg)) continue;
      seen.add(reg);
      const key = employerKey(h.name);
      let status = "active";
      let reason: string | null = null;
      if (excludeDomains.has(reg) || excludeNames.has(key) || excludeNames.has(employerBaseKey(key))) {
        status = "excluded";
        reason = "On the plan's exclude list";
      } else if (emailedDomains.has(reg)) {
        status = "excluded";
        reason = "You have already emailed someone at this company (setting: skip companies already emailed)";
      } else if (active >= max) {
        continue; // over the plan's company limit: not part of this run at all
      }
      if (status === "active") active++;
      await db.query(
        `insert into run_companies (run_id, domain, name, hq_country, headcount, industry, company_type, source, order_idx, status, exclude_reason)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) on conflict (run_id, domain) do nothing`,
        [ctx.run.id, domain, h.name.trim(), normalizeCountry(h.hqCountry ?? null), h.headcount ?? null, h.industry ?? null, h.companyType ?? null, h.source, orderIdx++, status, reason],
      );
    }
  };

  if (plan.companies.mode === "named") {
    if (!ctx.state.namedDone) {
      const missing = plan.companies.named.filter((c) => !normalizeDomain(c.domain));
      if (missing.length) {
        await ctx.log("warn", `Skipped ${missing.length} compan${missing.length === 1 ? "y" : "ies"} with no website domain in the plan: ${missing.slice(0, 8).map((c) => c.name).join(", ")}${missing.length > 8 ? "…" : ""}.`);
      }
      await add(
        plan.companies.named
          .filter((c) => normalizeDomain(c.domain))
          .map((c) => ({ name: c.name, domain: c.domain, hqCountry: c.hqCountry || null, companyType: c.type ? (COMPANY_TYPE_LABELS[c.type as CompanyType] ?? c.type) : null, source: c.suggested ? "plan (AI suggestion)" : "plan" })),
      );
      ctx.state.namedDone = true;
    }
  } else {
    const c = plan.companies.criteria;
    const segments: Array<CompanyType | null> = c.types.length ? c.types : [null];
    // One query per HQ country, because not every source reports a company's country back.
    const countryGroups: string[][] = c.hqCountries.length > 1 ? c.hqCountries.map((x) => [x]) : [c.hqCountries];
    const queries = segments.flatMap((type) => countryGroups.map((hq) => ({ type, hq })));
    const perQuery = Math.ceil(max / queries.length);
    const done = new Set<number>((ctx.state.companyQueriesDone as number[] | undefined) ?? []);
    const sources = ctx.sources("companies");
    if (!sources.length) await ctx.logOnce("no-company-source", "error", "No connected source can search for companies. Add a named company list to the plan, or connect Apollo or Hunter.");
    if (c.fundingStages.length && sources[0] === "apollo") {
      await ctx.logOnce("funding-filter", "info", "Apollo's company search has no funding-stage filter, so the funding stages in the plan were not applied there.");
    }

    for (let i = 0; i < queries.length; i++) {
      if (done.has(i)) continue;
      const { type, hq } = queries[i];
      let got = 0;
      for (const id of ctx.sources("companies")) {
        if (got >= perQuery) break;
        const meta = ctx.adapter(id).meta;
        const pageSize = meta.companyPageSize ?? 100;
        for (let page = 1; got < perQuery && page <= 5; page++) {
          const q: CompanyQuery = { type, industries: c.industries, fundingStages: c.fundingStages, headcountMin: c.headcountMin, headcountMax: c.headcountMax, hqCountries: hq, limit: Math.min(pageSize, perQuery - got), page };
          const key = cacheKey(q);
          let res = await cacheGet<CompanySearchResult>(db, ctx.userId, id, "companies", key, 30);
          if (!res) {
            const cost = meta.maxCost.companyPage ?? 0;
            if (!ctx.canSpend(id, cost)) {
              await ctx.capReached(id, "company searches");
              break;
            }
            const out = await ctx.call(id, "companies", (a, p) => a.searchCompanies!(p, q));
            if (!out.ok) {
              if (out.waitMs) {
                ctx.state.companyQueriesDone = [...done];
                return { waitMs: out.waitMs };
              }
              break;
            }
            res = out.value;
            await ctx.spend(id, "company_search", res.creditsUsed, { detail: `${type ?? "any"} / ${hq.join(", ") || "any country"} / page ${page}` });
            await cachePut(db, ctx.userId, id, "companies", key, { ...res, creditsUsed: 0 });
          }
          const before = seen.size;
          await add(res.companies.slice(0, perQuery - got).map((h) => ({ ...h, companyType: h.companyType ?? (type ? COMPANY_TYPE_LABELS[type] : null), source: id })));
          got += seen.size - before;
          if (!res.hasMore || !res.companies.length) break;
        }
      }
      done.add(i);
      ctx.state.companyQueriesDone = [...done];
      if (ctx.timeUp()) return "more";
    }
  }

  const total = (await db.query<{ n: number }>("select count(*)::int as n from run_companies where run_id = $1 and status = 'active'", [ctx.run.id])).rows[0].n;
  const excluded = (await db.query<{ n: number }>("select count(*)::int as n from run_companies where run_id = $1 and status = 'excluded'", [ctx.run.id])).rows[0].n;
  await ctx.log(total ? "info" : "error", `Company list ready: ${total} compan${total === 1 ? "y" : "ies"}${excluded ? `, ${excluded} left out (exclude list or already emailed)` : ""}.`);
  return "done";
}

export async function stageSponsorship(ctx: RunCtx): Promise<StageResult> {
  const { plan, db } = ctx;
  const loaded = await h1bDatasetLoaded(db);
  if (!loaded) {
    await ctx.logOnce(
      "h1b-missing",
      "warn",
      "The H-1B dataset has not been loaded, so sponsorship could not be checked. US employers are labelled \"Verify\" and none were filtered out. Load the data with: npm run h1b:import (see README).",
    );
  }
  const strict = plan.sponsorship === "required" && loaded && !plan.keepUnverifiedSponsors;

  for (;;) {
    const rows = (
      await db.query<{ domain: string; name: string; hq_country: string | null; status: string }>(
        "select domain, name, hq_country, status from run_companies where run_id = $1 and sponsorship_label is null order by order_idx limit 40",
        [ctx.run.id],
      )
    ).rows;
    if (!rows.length) break;
    for (const c of rows) {
      const match: SponsorMatch = loaded ? await lookupSponsor(db, c.name) : { kind: "none", evidence: "" };
      const { label, evidence } = companyLabel({ hqCountry: c.hq_country, match, planCountries: plan.locations.countries, datasetLoaded: loaded });
      // Left out only when there is no trace at all. A possible match is kept, labelled "Verify", for the user to judge.
      const drop = strict && c.status === "active" && match.kind === "none" && (label === LABEL_VERIFY || label === LABEL_VERIFY_CANADA);
      await db.query(
        `update run_companies set sponsorship_label = $3, sponsorship_evidence = $4, sponsorship = $5::jsonb,
           status = case when $6 then 'excluded' else status end,
           exclude_reason = case when $6 then $7 else exclude_reason end
         where run_id = $1 and domain = $2`,
        [ctx.run.id, c.domain, label, evidence, j({ kind: match.kind, matchedName: match.matchedName ?? null, source: match.source ?? null, fiscalYear: match.fiscalYear ?? null, approvals: match.approvals ?? null }), drop, "No H-1B sponsorship record found, and the plan requires sponsorship"],
      );
    }
    if (ctx.timeUp()) return "more";
  }

  const summary = (
    await db.query<{ sponsorship_label: string; status: string; n: number }>(
      "select sponsorship_label, status, count(*)::int as n from run_companies where run_id = $1 group by sponsorship_label, status",
      [ctx.run.id],
    )
  ).rows;
  const kept = summary.filter((s) => s.status === "active").map((s) => `${s.n} "${s.sponsorship_label}"`);
  const dropped = summary.filter((s) => s.status === "excluded" && (s.sponsorship_label === LABEL_VERIFY || s.sponsorship_label === LABEL_VERIFY_CANADA)).reduce((n, s) => n + s.n, 0);
  await ctx.log("info", `Sponsorship check: ${kept.join(", ") || "no companies kept"}.${strict && dropped ? ` ${dropped} US employer${dropped === 1 ? "" : "s"} with no sponsorship record left out.` : ""}`);
  return "done";
}
