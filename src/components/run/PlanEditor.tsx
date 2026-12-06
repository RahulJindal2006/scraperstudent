"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { getJson, patchJson, postJson, splitList } from "@/lib/client";
import type { Estimate } from "@/lib/estimate";
import { COMPANY_TYPE_LABELS, COMPANY_TYPES, FUNDING_STAGES, RECRUITER_TYPE_LABELS, RECRUITER_TYPES, type NamedCompany, type Plan, type SourceId } from "@/lib/plan/schema";
import type { ProviderState } from "@/lib/providers/keys";
import type { RunSummary } from "@/lib/runs";
import { Button, Check, ErrorNote, Notice, Section, TextField } from "../ui";

type Texts = { industries: string; hqCountries: string; exclude: string; roleFocus: string; countries: string; states: string; cities: string };

const join = (list: string[]) => list.join(", ");
const toNumber = (v: string, fallback: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? n : fallback;
};

/** "Shopify, shopify.com" / "Stripe<TAB>stripe.com" / "Figma" -> rows for the company list. */
function parseCompanyLines(text: string): NamedCompany[] {
  const out: NamedCompany[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parts = line.split(/[,\t]/).map((s) => s.trim()).filter(Boolean);
    if (!parts.length) continue;
    const domainAt = parts.findIndex((p, i) => i > 0 && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(p.replace(/^https?:\/\/(www\.)?/i, "").split("/")[0]));
    const domain = domainAt > 0 ? parts[domainAt].replace(/^https?:\/\/(www\.)?/i, "").split("/")[0].toLowerCase() : "";
    out.push({ name: parts[0], domain, hqCountry: "", type: "", suggested: false });
  }
  return out;
}

export function PlanEditor({ run, hasAi, onChecked }: { run: RunSummary; hasAi: boolean; onChecked: (run: RunSummary) => void }) {
  const [plan, setPlan] = useState<Plan>(run.plan);
  const c = plan.companies;
  const [texts, setTexts] = useState<Texts>({
    industries: join(c.criteria.industries),
    hqCountries: join(c.criteria.hqCountries),
    exclude: join(c.exclude),
    roleFocus: join(plan.roleFocus),
    countries: join(plan.locations.countries),
    states: join(plan.locations.states),
    cities: join(plan.locations.cities),
  });
  const [providers, setProviders] = useState<ProviderState[] | null>(null);
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState<"save" | "suggest" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [suggestNote, setSuggestNote] = useState<string | null>(null);

  useEffect(() => {
    getJson<{ providers: ProviderState[] }>("/api/providers")
      .then((d) => setProviders(d.providers.filter((p) => p.id !== "anthropic")))
      .catch(() => setProviders([]));
  }, []);

  const setCompanies = (patch: Partial<Plan["companies"]>) => setPlan((p) => ({ ...p, companies: { ...p.companies, ...patch } }));
  const setCriteria = (patch: Partial<Plan["companies"]["criteria"]>) => setPlan((p) => ({ ...p, companies: { ...p.companies, criteria: { ...p.companies.criteria, ...patch } } }));
  const setNamed = (named: NamedCompany[]) => setCompanies({ named });
  const setText = (key: keyof Texts) => (e: React.ChangeEvent<HTMLInputElement>) => setTexts((t) => ({ ...t, [key]: e.target.value }));
  const toggle = <T,>(list: T[], item: T, on: boolean) => (on ? [...new Set([...list, item])] : list.filter((x) => x !== item));

  /** The plan as it will be saved: text boxes folded back into lists. */
  function assembled(): Plan {
    const named = c.named.filter((n) => n.name.trim());
    return {
      ...plan,
      companies: {
        ...c,
        named,
        maxCompanies: c.mode === "named" ? Math.max(1, named.length) : c.maxCompanies,
        exclude: splitList(texts.exclude),
        criteria: { ...c.criteria, industries: splitList(texts.industries).map((s) => s.toLowerCase()), hqCountries: splitList(texts.hqCountries) },
      },
      roleFocus: splitList(texts.roleFocus),
      locations: { countries: splitList(texts.countries), states: splitList(texts.states), cities: splitList(texts.cities) },
    };
  }

  async function saveAndCheck() {
    setBusy("save");
    setError(null);
    try {
      await patchJson(`/api/runs/${run.id}`, { plan: assembled() });
      const out = await postJson<{ run: RunSummary; estimate: Estimate }>(`/api/runs/${run.id}/estimate`);
      onChecked(out.run);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the plan.");
    } finally {
      setBusy(null);
    }
  }

  async function suggest() {
    setBusy("suggest");
    setError(null);
    try {
      const out = await postJson<{ companies: NamedCompany[] }>(`/api/runs/${run.id}/suggest-companies`, { plan: assembled(), count: Math.min(100, Math.max(10, c.maxCompanies)) });
      if (!out.companies.length) setSuggestNote("Claude had no confident suggestions for these criteria.");
      else {
        setCompanies({ mode: "named", named: [...c.named.filter((n) => n.name.trim()), ...out.companies] });
        setSuggestNote(`Added ${out.companies.length} suggestions. They come from Claude's general knowledge, not from a data source: check the names and website domains, and remove any that do not fit.`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not get suggestions.");
    } finally {
      setBusy(null);
    }
  }

  const connected = (providers ?? []).filter((p) => p.connected);
  const enabled = plan.sources.order.filter((id) => connected.some((p) => p.id === id));
  const available = connected.filter((p) => !enabled.includes(p.id as SourceId));
  const setOrder = (order: SourceId[]) => setPlan((p) => ({ ...p, sources: { ...p.sources, order } }));
  const moveSource = (id: SourceId, by: -1 | 1) => {
    const order = [...enabled];
    const i = order.indexOf(id);
    const j = i + by;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    setOrder(order);
  };
  const missingDomains = c.named.filter((n) => n.name.trim() && !n.domain.trim()).length;

  return (
    <div className="space-y-8">
      <div>
        <h2 className="text-[1.5rem]">Check the plan</h2>
        <p className="mt-1 max-w-[44rem] text-ink-soft">This is how your request was read. Change anything that is off. The yellow boxes are yours to edit, and nothing runs from this page.</p>
      </div>

      {run.planNotes.length ? (
        <Notice tone="warn" title="Worth a look">
          <ul className="list-disc space-y-0.5 pl-5">
            {run.planNotes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </Notice>
      ) : null}

      <TextField label="Name for this search" hint="Used in the Excel file name" value={plan.name} maxLength={60} onChange={(e) => setPlan({ ...plan, name: e.target.value })} className="max-w-[30rem]" />

      <Section title="Companies">
        <div className="flex flex-wrap gap-x-8">
          <Check type="radio" name="mode" label="Find companies by criteria" checked={c.mode === "criteria"} onChange={() => setCompanies({ mode: "criteria" })} />
          <Check type="radio" name="mode" label="Use my own list of companies" checked={c.mode === "named"} onChange={() => setCompanies({ mode: "named" })} />
        </div>

        {c.mode === "criteria" ? (
          <div className="mt-3 grid gap-x-8 gap-y-4 md:grid-cols-2">
            <fieldset>
              <legend className="mb-1 font-semibold">Type of company</legend>
              {COMPANY_TYPES.map((t) => (
                <Check key={t} label={COMPANY_TYPE_LABELS[t]} checked={c.criteria.types.includes(t)} onChange={(on) => setCriteria({ types: toggle(c.criteria.types, t, on) })} />
              ))}
            </fieldset>
            <fieldset>
              <legend className="mb-1 font-semibold">
                Funding stage <span className="font-normal text-ink-soft">only some sources can filter on this</span>
              </legend>
              <div className="grid grid-cols-2">
                {FUNDING_STAGES.map((s) => (
                  <Check key={s} label={s} checked={c.criteria.fundingStages.includes(s)} onChange={(on) => setCriteria({ fundingStages: toggle(c.criteria.fundingStages, s, on) })} />
                ))}
              </div>
            </fieldset>
            <TextField label="Industry" hint="separate with commas" value={texts.industries} onChange={setText("industries")} placeholder="artificial intelligence, fintech" />
            <TextField label="Headquarters country" hint="leave empty for anywhere" value={texts.hqCountries} onChange={setText("hqCountries")} placeholder="United States, Canada" />
            <div className="grid grid-cols-2 gap-3">
              <TextField label="Employees, from" type="number" min={0} value={c.criteria.headcountMin ?? ""} onChange={(e) => setCriteria({ headcountMin: e.target.value === "" ? null : Math.max(0, toNumber(e.target.value, 0)) })} />
              <TextField label="Employees, to" type="number" min={0} value={c.criteria.headcountMax ?? ""} onChange={(e) => setCriteria({ headcountMax: e.target.value === "" ? null : Math.max(0, toNumber(e.target.value, 0)) })} />
            </div>
            <TextField label="Most companies to look at" type="number" min={1} max={500} value={c.maxCompanies} onChange={(e) => setCompanies({ maxCompanies: Math.min(500, Math.max(1, toNumber(e.target.value, c.maxCompanies))) })} />
            <div className="md:col-span-2">
              <Notice tone="info">
                <p>
                  Data sources search on industry, size and country. For well-known groups such as “big tech” or “the big banks”, a named list is usually cleaner.{" "}
                  {hasAi ? "You can ask Claude for a starting list and edit it." : "With a Claude key in Settings, you can ask for a starting list here."}
                </p>
                {hasAi ? (
                  <div className="mt-2">
                    <Button small busy={busy === "suggest"} onClick={suggest}>
                      Suggest companies for these criteria
                    </Button>
                  </div>
                ) : null}
              </Notice>
            </div>
          </div>
        ) : (
          <div className="mt-3 space-y-3">
            {suggestNote ? <Notice tone="warn">{suggestNote}</Notice> : null}
            {missingDomains ? (
              <Notice tone="warn">
                {missingDomains} {missingDomains === 1 ? "company has" : "companies have"} no website domain yet. Companies without one are skipped, because the domain is how sources find the right employer.
              </Notice>
            ) : null}
            <div className="overflow-x-auto">
              <table className="sheet">
                <thead>
                  <tr>
                    <th>Company</th>
                    <th>Website domain</th>
                    <th>HQ country</th>
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {c.named.map((n, i) => (
                    <tr key={i}>
                      <td className="yours">
                        <input aria-label="Company name" className="w-full bg-transparent" value={n.name} onChange={(e) => setNamed(c.named.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)))} />
                        {n.suggested ? <span className="text-[0.85rem] text-warn">AI suggestion</span> : null}
                      </td>
                      <td className="yours">
                        <input aria-label={`Website domain for ${n.name}`} className="w-full bg-transparent" placeholder="company.com" value={n.domain} onChange={(e) => setNamed(c.named.map((x, k) => (k === i ? { ...x, domain: e.target.value.trim().toLowerCase() } : x)))} />
                      </td>
                      <td className="yours">
                        <input aria-label={`HQ country for ${n.name}`} className="w-full bg-transparent" placeholder="United States" value={n.hqCountry} onChange={(e) => setNamed(c.named.map((x, k) => (k === i ? { ...x, hqCountry: e.target.value } : x)))} />
                      </td>
                      <td className="text-right">
                        <button type="button" className="font-semibold text-stop hover:underline" onClick={() => setNamed(c.named.filter((_, k) => k !== i))}>
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                  {!c.named.length ? (
                    <tr>
                      <td colSpan={4} className="text-ink-soft">
                        No companies yet. Add one, or paste a list below.
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button small onClick={() => setNamed([...c.named, { name: "", domain: "", hqCountry: "", type: "", suggested: false }])}>
                Add a company
              </Button>
              {hasAi ? (
                <Button small busy={busy === "suggest"} onClick={suggest}>
                  Suggest more with Claude
                </Button>
              ) : null}
            </div>
            <div>
              <label htmlFor="paste-companies" className="mb-1 block font-semibold">
                Paste a list <span className="font-normal text-ink-soft">one company per line, with its domain after a comma if you have it</span>
              </label>
              <textarea id="paste-companies" rows={3} className="field" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={"Shopify, shopify.com\nStripe, stripe.com"} />
              <div className="mt-2">
                <Button
                  small
                  disabled={!paste.trim()}
                  onClick={() => {
                    setNamed([...c.named, ...parseCompanyLines(paste)]);
                    setPaste("");
                  }}
                >
                  Add these to the list
                </Button>
              </div>
            </div>
          </div>
        )}

        <div className="mt-4 grid gap-x-8 gap-y-2 md:grid-cols-2">
          <TextField label="Leave out" hint="company names or domains" value={texts.exclude} onChange={setText("exclude")} placeholder="Scotiabank, example.com" />
          <div className="self-end">
            <Check label="Also skip other people at companies I've already emailed" hint="Off by default. Uses your Already Contacted list." checked={plan.skipContactedCompanies} onChange={(v) => setPlan({ ...plan, skipContactedCompanies: v })} />
          </div>
        </div>
      </Section>

      <Section title="Who to find">
        <div className="grid gap-x-8 gap-y-4 md:grid-cols-2">
          <fieldset>
            <legend className="mb-1 font-semibold">Kinds of recruiter</legend>
            {RECRUITER_TYPES.map((t) => (
              <Check
                key={t}
                label={RECRUITER_TYPE_LABELS[t]}
                hint={t === "hiringManagers" ? "Not recruiters. Off unless you ask for them." : undefined}
                checked={plan.recruiterTypes[t]}
                onChange={(on) => setPlan({ ...plan, recruiterTypes: { ...plan.recruiterTypes, [t]: on } })}
              />
            ))}
          </fieldset>
          <div className="space-y-4">
            <TextField label="Roles you are after" hint="separate with commas" value={texts.roleFocus} onChange={setText("roleFocus")} placeholder="product management, AI engineering" />
            <p className="leading-snug text-ink-soft">Recruiters who clearly hire for something else (sales, finance, supply chain and so on) are left out unless that is one of your roles.</p>
          </div>
        </div>
      </Section>

      <Section title="Where">
        <div className="grid gap-x-8 gap-y-4 md:grid-cols-3">
          <TextField label="Countries" value={texts.countries} onChange={setText("countries")} placeholder="United States, Canada" />
          <TextField label="States or provinces" value={texts.states} onChange={setText("states")} placeholder="Ontario, California" />
          <TextField label="Cities" value={texts.cities} onChange={setText("cities")} placeholder="Toronto, New York" />
        </div>
        <p className="mt-2 text-ink-soft">Leave all three empty to search anywhere.</p>
      </Section>

      <Section title="US visa sponsorship">
        <Check type="radio" name="sponsorship" label="Required" hint="Only keep US employers with a record of sponsoring H-1B visas. Canadian employers stay in for Canada-based roles." checked={plan.sponsorship === "required"} onChange={() => setPlan({ ...plan, sponsorship: "required" })} />
        {plan.sponsorship === "required" ? (
          <div className="mb-1 ml-6 border-l-2 border-rule pl-3">
            <Check label="Keep US employers with no sponsorship record too" hint="They are labelled “Verify” so you can check them yourself." checked={plan.keepUnverifiedSponsors} onChange={(v) => setPlan({ ...plan, keepUnverifiedSponsors: v })} />
          </div>
        ) : null}
        <Check type="radio" name="sponsorship" label="Not required" hint="Do not filter. Each company is still labelled." checked={plan.sponsorship === "not_required"} onChange={() => setPlan({ ...plan, sponsorship: "not_required" })} />
        <Check type="radio" name="sponsorship" label="Doesn't matter" hint="Do not filter. Each company is still labelled." checked={plan.sponsorship === "any"} onChange={() => setPlan({ ...plan, sponsorship: "any" })} />
      </Section>

      <Section title="How many">
        <div className="grid max-w-[30rem] grid-cols-2 gap-x-8">
          <TextField label="Contacts wanted" type="number" min={1} max={2000} value={plan.targetContacts} onChange={(e) => setPlan({ ...plan, targetContacts: Math.min(2000, Math.max(1, toNumber(e.target.value, plan.targetContacts))) })} />
          <TextField label="Most per company" type="number" min={1} max={50} value={plan.maxPerCompany} onChange={(e) => setPlan({ ...plan, maxPerCompany: Math.min(50, Math.max(1, toNumber(e.target.value, plan.maxPerCompany))) })} />
        </div>
        <p className="mt-2 max-w-[44rem] text-ink-soft">When a company has more matching people than this, the best-fitting titles are kept.</p>
      </Section>

      <Section title="Sources, in the order to try them">
        {providers === null ? (
          <p className="text-ink-soft">Loading your sources…</p>
        ) : !connected.length ? (
          <Notice tone="warn" title="No account is connected">
            Connect Apollo or Hunter in <Link href="/settings">Settings</Link>, then come back. Your plan is saved.
          </Notice>
        ) : (
          <>
            <ol className="max-w-[40rem] border-t border-rule">
              {enabled.map((id, i) => {
                const p = connected.find((x) => x.id === id)!;
                return (
                  <li key={id} className="flex items-center gap-3 border-b border-rule py-2">
                    <span className="w-5 text-right text-ink-soft">{i + 1}</span>
                    <span className="flex-1">
                      <span className="font-semibold">{p.label}</span>
                      {p.status === "error" ? <span className="ml-2 text-stop">last test failed</span> : null}
                    </span>
                    <Button small disabled={i === 0} onClick={() => moveSource(id, -1)} aria-label={`Try ${p.label} earlier`}>
                      Up
                    </Button>
                    <Button small disabled={i === enabled.length - 1} onClick={() => moveSource(id, 1)} aria-label={`Try ${p.label} later`}>
                      Down
                    </Button>
                    <Button small onClick={() => setOrder(enabled.filter((x) => x !== id))}>
                      Leave out
                    </Button>
                  </li>
                );
              })}
            </ol>
            {available.length ? (
              <p className="mt-2 flex flex-wrap items-center gap-2">
                <span className="text-ink-soft">Connected but not used in this search:</span>
                {available.map((p) => (
                  <Button key={p.id} small onClick={() => setOrder([...enabled, p.id as SourceId])}>
                    Use {p.label}
                  </Button>
                ))}
              </p>
            ) : null}
            <p className="mt-2 max-w-[44rem] leading-snug text-ink-soft">
              People are searched and emails are looked up in this order, and the first email found is kept. Sources that answer later through a callback (SignalHire) are always asked last.
            </p>
            <div className="mt-3">
              <Check label="Verify found emails" hint="Uses Hunter's verifier, half a credit per address." checked={plan.sources.verify} onChange={(v) => setPlan({ ...plan, sources: { ...plan.sources, verify: v } })} />
              {connected.some((p) => p.id === "outscraper") ? (
                <Check label="Also collect shared recruiting inboxes (Outscraper)" hint="Addresses like careers@. Always labelled as generic and flagged." checked={plan.sources.genericInboxes} onChange={(v) => setPlan({ ...plan, sources: { ...plan.sources, genericInboxes: v } })} />
              ) : null}
            </div>
          </>
        )}
      </Section>

      <div className="sticky bottom-0 -mx-5 border-t border-ink bg-paper px-5 py-3">
        <ErrorNote error={error} />
        <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-2">
          <Button kind="primary" busy={busy === "save"} onClick={saveAndCheck}>
            Save and check the cost
          </Button>
          <span className="text-ink-soft">Next you will see what this costs. Still nothing runs.</span>
        </div>
      </div>
    </div>
  );
}
