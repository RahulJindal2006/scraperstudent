/**
 * The cost check (step 5). Pure arithmetic on the plan and each provider's documented
 * prices, so the user sees an estimate and a hard cap per provider before anything is
 * spent. The pipeline enforces the caps; this file only proposes them.
 */
import type { Plan, SourceId } from "./plan/schema";
import { ADAPTERS } from "./providers";
import type { Capability, CreditInfo } from "./providers/types";

/** How many people one search asks a source for. Shared with the pipeline so the estimate matches what runs. */
export function peopleSearchLimit(id: SourceId, maxPerCompany: number): number {
  if (id === "pdl") return Math.min(25, maxPerCompany); // PDL bills every record it returns
  if (id === "hunter") return 10; // one credit, and the free plan's ceiling
  return Math.min(50, Math.max(15, maxPerCompany * 4));
}

export type EstimateLine = {
  provider: SourceId;
  action: "company_search" | "people_search" | "email" | "verify" | "inbox";
  label: string;
  expected: number;
  max: number;
  note: string;
};

export type ProviderEstimate = {
  provider: SourceId;
  label: string;
  unit: string;
  expected: number;
  max: number;
  available: number | null;
  availableNote: string | null;
  suggestedCap: number;
  warning: string | null;
};

export type Estimate = {
  lines: EstimateLine[];
  providers: ProviderEstimate[];
  /** Problems that stop the run from being started. */
  blockers: string[];
  warnings: string[];
  companies: number;
  usesAi: boolean;
  generatedAt: string;
};

export type ProviderSnapshot = {
  id: SourceId;
  connected: boolean;
  capabilityStatus: Partial<Record<Capability, { ok: boolean; reason?: string }>> | null;
  credits: CreditInfo | null;
};

const round = (n: number) => Math.ceil(n * 2) / 2; // credits come in halves (Hunter verification)

export function estimateRun(plan: Plan, snapshots: ProviderSnapshot[], opts: { hasAi: boolean; h1bLoaded: boolean }): Estimate {
  const byId = new Map(snapshots.map((s) => [s.id, s]));
  const order = plan.sources.order.filter((id) => byId.get(id)?.connected);
  const can = (id: SourceId, cap: Capability) => ADAPTERS[id].meta.capabilities.includes(cap) && byId.get(id)?.capabilityStatus?.[cap]?.ok !== false;
  const blocked = (id: SourceId, cap: Capability) => ADAPTERS[id].meta.capabilities.includes(cap) && byId.get(id)?.capabilityStatus?.[cap]?.ok === false;

  const lines: EstimateLine[] = [];
  const blockers: string[] = [];
  const warnings: string[] = [];

  const T = plan.targetContacts;
  const M = plan.maxPerCompany;
  const named = plan.companies.named.filter((c) => c.domain.trim());
  const N = plan.companies.mode === "named" ? named.length : plan.companies.maxCompanies;

  if (!order.length) blockers.push("No data source is connected. Connect Apollo or Hunter in Settings first.");
  for (const id of plan.sources.order) {
    if (!byId.get(id)?.connected) continue;
    for (const cap of ["people", "email"] as Capability[]) {
      if (blocked(id, cap)) warnings.push(`${ADAPTERS[id].meta.label}: ${cap === "people" ? "people search" : "email lookup"} is not available. ${byId.get(id)?.capabilityStatus?.[cap]?.reason ?? ""}`.trim());
    }
  }

  // A. Companies
  if (plan.companies.mode === "named") {
    const missing = plan.companies.named.length - named.length;
    if (!named.length) blockers.push("Add at least one company with its website domain.");
    else if (missing) warnings.push(`${missing} named compan${missing === 1 ? "y has" : "ies have"} no website domain and will be skipped.`);
  } else {
    const src = order.find((id) => can(id, "companies"));
    if (!src) blockers.push("None of your connected sources can search for companies. Connect Apollo or Hunter, or switch to a named company list.");
    else {
      const segments = Math.max(1, plan.companies.criteria.types.length);
      const countries = Math.max(1, plan.companies.criteria.hqCountries.length);
      const queries = segments * countries;
      const perQuery = Math.ceil(plan.companies.maxCompanies / queries);
      const pageSize = ADAPTERS[src].meta.companyPageSize ?? 100;
      const pages = queries * Math.ceil(perQuery / pageSize);
      const cost = (ADAPTERS[src].meta.maxCost.companyPage ?? 0) * pages;
      lines.push({
        provider: src,
        action: "company_search",
        label: "Find companies",
        expected: cost,
        max: cost,
        note: cost ? `${pages} search page${pages === 1 ? "" : "s"} at ${ADAPTERS[src].meta.maxCost.companyPage} credit each` : "Free on this source",
      });
    }
  }

  // C. People search: the first source covers every company, later ones fill gaps.
  const peopleSources = order.filter((id) => can(id, "people"));
  if (!peopleSources.length && order.length) blockers.push("None of your connected sources can search for recruiters with your current plan. See the notes under each source in Settings.");
  peopleSources.forEach((id, i) => {
    const per = ADAPTERS[id].meta.maxCost.peopleSearch?.(peopleSearchLimit(id, M)) ?? 0;
    const max = per * N;
    const expected = i === 0 ? max : round(max * 0.3);
    lines.push({
      provider: id,
      action: "people_search",
      label: "Find recruiters",
      expected,
      max,
      note: per === 0 ? "Search is free on this source" : i === 0 ? `${per} credit${per === 1 ? "" : "s"} per company, ${N} companies` : `Only for companies where earlier sources found too few (${per} per company)`,
    });
  });

  // F. Emails: stop at the first source that returns one.
  const emailSources = order.filter((id) => can(id, "email"));
  if (!emailSources.length && order.length && !peopleSources.includes("hunter")) {
    warnings.push("No connected source can look up email addresses, so results may have no emails.");
  }
  emailSources.forEach((id, i) => {
    const each = ADAPTERS[id].meta.maxCost.email ?? 1;
    const max = round(T * 1.3 * each);
    const expected = i === 0 ? round(T * each) : round(T * 0.15 * each);
    lines.push({
      provider: id,
      action: "email",
      label: "Get emails",
      expected,
      max,
      note: i === 0 ? `${each} credit per person, ${T} people (people already in your cache are free)` : "Fallback, only for people the earlier sources had no email for",
    });
  });

  // H. Verification
  if (plan.sources.verify) {
    const verifier = order.find((id) => can(id, "verify"));
    if (!verifier) warnings.push("No verifier is connected (Hunter is the default), so emails will be labelled from each source's own status only.");
    else {
      const each = ADAPTERS[verifier].meta.maxCost.verify ?? 0.5;
      lines.push({ provider: verifier, action: "verify", label: "Verify emails", expected: round(T * each), max: round(T * 1.3 * each), note: `${each} credit per address` });
    }
  }

  if (plan.sources.genericInboxes) {
    if (order.includes("outscraper") && can("outscraper", "inbox")) {
      lines.push({ provider: "outscraper", action: "inbox", label: "Shared recruiting inboxes", expected: N, max: N, note: "1 domain per company (Outscraper bills per domain)" });
    } else warnings.push("Shared inboxes are switched on but Outscraper is not connected.");
  }

  if (plan.sponsorship === "required" && !opts.h1bLoaded) {
    warnings.push("The H-1B dataset is not loaded, so sponsorship cannot be checked: every US employer will be labelled \"Verify\" and none will be filtered out. See the README (npm run h1b:import).");
  }
  if (N * M < T) {
    warnings.push(`${N} compan${N === 1 ? "y" : "ies"} at up to ${M} people each gives at most ${N * M} contacts, below your target of ${T}.`);
  }

  const providers: ProviderEstimate[] = [];
  for (const id of order) {
    const mine = lines.filter((l) => l.provider === id);
    if (!mine.length) continue;
    const expected = mine.reduce((s, l) => s + l.expected, 0);
    const max = mine.reduce((s, l) => s + l.max, 0);
    const credits = byId.get(id)?.credits ?? null;
    const available = credits?.remaining ?? null;
    const suggestedCap = available === null ? max : Math.min(max, Math.floor(available * 2) / 2);
    let warning: string | null = null;
    if (available !== null && available < expected) {
      warning = `You have ${available} ${ADAPTERS[id].meta.creditUnit} left on ${ADAPTERS[id].meta.label}; this plan expects about ${expected}. The run will stop at the cap and keep what it found.`;
    }
    providers.push({
      provider: id,
      label: ADAPTERS[id].meta.label,
      unit: ADAPTERS[id].meta.creditUnit,
      expected,
      max,
      available,
      availableNote: credits?.note ?? (available === null ? "Balance not reported by this source" : null),
      suggestedCap,
      warning,
    });
  }

  return { lines, providers, blockers, warnings, companies: N, usesAi: opts.hasAi, generatedAt: new Date().toISOString() };
}
