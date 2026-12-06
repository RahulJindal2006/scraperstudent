/**
 * US visa sponsorship labels (pipeline stage B).
 *
 * Evidence comes from two public US government datasets loaded into the h1b_employers
 * table by `npm run h1b:import`:
 *   - USCIS H-1B Employer Data Hub (approvals and denials per employer per fiscal year)
 *   - DOL OFLC LCA disclosure files (certified labor condition applications)
 *
 * A match means the employer has sponsored H-1B workers before. It does not promise
 * sponsorship for any particular role, and says nothing about internships, which
 * international students normally do on CPT or OPT. The workbook's Summary says so.
 */
import type { Queryable } from "./db";
import { env } from "./env";

/**
 * Demo mode loads invented employers (source "DEMO") so the invented demo companies have
 * something to match. If the same database is later used for real, those rows must not
 * count: they would make the data look "loaded" and every real company look like a non-sponsor.
 */
const realRows = () => (env.demoMode ? "true" : "source <> 'DEMO'");

export const LABEL_YES = "Yes – known H-1B sponsor";
export const LABEL_NA_CANADA = "N/A – Canadian employer, Canada role";
export const LABEL_VERIFY_CANADA = "Verify – Canadian employer, US office";
export const LABEL_VERIFY = "Verify";
export const SPONSORSHIP_LABELS = [LABEL_YES, LABEL_NA_CANADA, LABEL_VERIFY_CANADA, LABEL_VERIFY] as const;

const LEGAL_SUFFIXES = new Set([
  "inc", "incorporated", "llc", "corp", "corporation", "co", "company", "ltd", "limited", "lp", "llp", "plc", "pllc",
  "pc", "na", "sa", "ag", "gmbh", "bv", "nv", "ulc", "lllp", "pbc",
]);

const GENERIC_TAIL = new Set([
  "services", "service", "technologies", "technology", "systems", "solutions", "labs", "software", "group", "holdings",
  "international", "global", "usa", "us", "america", "americas", "platforms", "com", "enterprises", "worldwide",
]);

/** "META PLATFORMS, INC." -> "meta platforms";  "Amazon.com Services LLC" -> "amazon com services" */
export function employerKey(name: string): string {
  let s = name.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  s = s.replace(/\([^)]*\)/g, " ").replace(/&/g, " and ").replace(/\bd\/?b\/?a\b.*$/, " ");
  // "n.a." / "l.l.c." -> "na" / "llc"
  s = s.replace(/\b([a-z])\.(?=[a-z]\b|[a-z]\.)/g, "$1").replace(/[^a-z0-9]+/g, " ").trim();
  const words = s.split(" ").filter(Boolean);
  if (words[0] === "the" && words.length > 1) words.shift();
  while (words.length > 1 && LEGAL_SUFFIXES.has(words[words.length - 1])) words.pop();
  return words.join(" ");
}

/** employerKey minus generic trailing words: "amazon com services" -> "amazon" */
export function employerBaseKey(key: string): string {
  const words = key.split(" ").filter(Boolean);
  while (words.length > 1 && GENERIC_TAIL.has(words[words.length - 1])) words.pop();
  return words.join(" ");
}

export type SponsorMatch = {
  kind: "yes" | "possible" | "none";
  matchedName?: string;
  source?: string;
  fiscalYear?: number;
  approvals?: number;
  evidence: string;
};

type Agg = { name: string; name_key: string; source: string; fiscal_year: number; approvals: number; denials: number };

function describe(a: Agg): string {
  const n = a.approvals.toLocaleString("en-US");
  if (a.source === "USCIS") return `USCIS H-1B Employer Data Hub FY${a.fiscal_year}: ${n} approval${a.approvals === 1 ? "" : "s"} (as "${a.name}")`;
  if (a.source === "DOL LCA") return `DOL LCA disclosure data FY${a.fiscal_year}: ${n} certified H-1B application${a.approvals === 1 ? "" : "s"} (as "${a.name}")`;
  return `${a.source} sample data FY${a.fiscal_year}: ${n} approvals (as "${a.name}")`;
}

/** Best row for one legal entity: USCIS before DOL, then the most recent year. */
function best(rows: Agg[]): Agg | null {
  const withApprovals = rows.filter((r) => r.approvals > 0);
  const pool = withApprovals.length ? withApprovals : rows;
  if (!pool.length) return null;
  return [...pool].sort(
    (a, b) => Number(b.source === "USCIS") - Number(a.source === "USCIS") || b.fiscal_year - a.fiscal_year || b.approvals - a.approvals,
  )[0];
}

export async function h1bDatasetLoaded(q: Queryable): Promise<boolean> {
  return (await q.query(`select 1 from h1b_employers where ${realRows()} limit 1`)).rows.length > 0;
}

export async function h1bDatasetSummary(q: Queryable): Promise<Array<{ source: string; fiscal_year: number; employers: number }>> {
  return (
    await q.query<{ source: string; fiscal_year: number; employers: number }>(
      `select source, fiscal_year, count(*)::int as employers from h1b_employers where ${realRows()} group by source, fiscal_year order by fiscal_year desc, source`,
    )
  ).rows;
}

/**
 * Look an employer up by name.
 *   1. exact normalised legal name                      -> yes
 *   2. same name once generic trailing words are removed -> yes ("Amazon" = "Amazon.com Services LLC")
 *   3. very similar spelling (trigram >= 0.9)            -> yes
 *   4. fairly similar, or our name sits inside theirs    -> possible: shown as evidence, label stays "Verify"
 */
export async function lookupSponsor(q: Queryable, companyName: string): Promise<SponsorMatch> {
  const key = employerKey(companyName);
  if (!key) return { kind: "none", evidence: "No company name to look up." };
  const cols = "name, name_key, source, fiscal_year, approvals, denials";

  const real = realRows();
  const exact = (await q.query<Agg>(`select ${cols} from h1b_employers where name_key = $1 and ${real}`, [key])).rows;
  let hit = best(exact);

  if (!hit) {
    const base = employerBaseKey(key);
    if (base.length >= 3) {
      const rows = (await q.query<Agg>(`select ${cols} from h1b_employers where base_key = $1 and ${real}`, [base])).rows;
      if (rows.length) {
        // Several legal entities can share a base name: take the one with the most approvals.
        const totals = new Map<string, number>();
        for (const r of rows) totals.set(r.name_key, (totals.get(r.name_key) ?? 0) + r.approvals);
        const top = [...totals.entries()].sort((a, b) => b[1] - a[1])[0][0];
        hit = best(rows.filter((r) => r.name_key === top));
      }
    }
  }

  if (!hit && key.length >= 4) {
    // sim: overall likeness of the two names. wsim: how completely our name appears inside
    // the legal name ("snowflake" inside "snowflake computing").
    const similar = (
      await q.query<Agg & { sim: number; wsim: number }>(
        `select ${cols}, similarity(name_key, $1)::float8 as sim, word_similarity($1, name_key)::float8 as wsim from h1b_employers
         where (name_key % $1 or $1 <% name_key) and ${real}
         order by greatest(similarity(name_key, $1), word_similarity($1, name_key)) desc, approvals desc limit 5`,
        [key],
      )
    ).rows;
    const top = similar[0];
    if (top && top.sim >= 0.9) hit = best(similar.filter((r) => r.name_key === top.name_key));
    else if (top && (top.sim >= 0.55 || top.wsim >= 0.9)) {
      return {
        kind: "possible",
        matchedName: top.name,
        source: top.source,
        fiscalYear: top.fiscal_year,
        approvals: top.approvals,
        evidence: `No exact match. Closest name in the H-1B data: "${top.name}" (FY${top.fiscal_year}, ${top.approvals.toLocaleString("en-US")} approvals). Confirm it is the same employer.`,
      };
    }
  }

  if (!hit) return { kind: "none", evidence: "No match in the loaded H-1B data." };
  if (hit.approvals <= 0) {
    return { kind: "none", matchedName: hit.name, evidence: `Found in the H-1B data as "${hit.name}" but with no approvals in FY${hit.fiscal_year}.` };
  }
  return { kind: "yes", matchedName: hit.name, source: hit.source, fiscalYear: hit.fiscal_year, approvals: hit.approvals, evidence: describe(hit) };
}

/** The label for a company, before any single contact's location is considered. */
export function companyLabel(input: { hqCountry: string | null; match: SponsorMatch; planCountries: string[]; datasetLoaded: boolean }): { label: string; evidence: string } {
  const canadian = input.hqCountry === "Canada";
  const planIncludesCanada = input.planCountries.length === 0 || input.planCountries.includes("Canada");
  const m = input.match;
  if (canadian && planIncludesCanada) {
    return {
      label: LABEL_NA_CANADA,
      evidence: m.kind === "yes" ? `Canada-based roles need no US visa. Its US entity has sponsored H-1B: ${m.evidence}` : "Canadian employer. Canada-based roles need no US visa.",
    };
  }
  if (m.kind === "yes") return { label: LABEL_YES, evidence: m.evidence };
  const missing = input.datasetLoaded ? m.evidence : "The H-1B dataset has not been loaded, so this could not be checked.";
  if (canadian) return { label: LABEL_VERIFY_CANADA, evidence: `Canadian employer; the role would be at a US office. ${missing}` };
  return { label: LABEL_VERIFY, evidence: missing };
}

/** The label for one contact: a Canadian employer's label depends on where the contact sits. */
export function contactLabel(input: { companyLabel: string | null; hqCountry: string | null; matchKind: string | null; contactCountry: string | null }): string {
  const base = input.companyLabel ?? LABEL_VERIFY;
  if (input.hqCountry !== "Canada") return base;
  if (input.contactCountry === "Canada") return LABEL_NA_CANADA;
  if (input.contactCountry === "United States") return input.matchKind === "yes" ? LABEL_YES : LABEL_VERIFY_CANADA;
  return base;
}

export type H1bRow = { name: string; state?: string | null; fiscalYear: number; approvals: number; denials?: number; source: "USCIS" | "DOL LCA" | "DEMO" };

/**
 * Insert or replace employer rows. Pass a whole file's rows in one call: lines for the
 * same employer are added up here, and re-importing a file replaces its earlier numbers.
 */
export async function upsertH1bRows(q: Queryable, rows: H1bRow[]): Promise<number> {
  // Aggregate first: the same employer appears on many lines (one per NAICS code, city...).
  const agg = new Map<string, { name: string; name_key: string; base_key: string; state: string | null; fiscal_year: number; approvals: number; denials: number; source: string }>();
  for (const r of rows) {
    const name_key = employerKey(r.name);
    if (!name_key || !Number.isFinite(r.fiscalYear)) continue;
    const k = `${name_key}|${r.source}|${r.fiscalYear}`;
    const cur = agg.get(k);
    if (cur) {
      cur.approvals += r.approvals;
      cur.denials += r.denials ?? 0;
    } else {
      agg.set(k, { name: r.name.trim(), name_key, base_key: employerBaseKey(name_key), state: r.state ?? null, fiscal_year: r.fiscalYear, approvals: r.approvals, denials: r.denials ?? 0, source: r.source });
    }
  }
  const all = [...agg.values()];
  for (let i = 0; i < all.length; i += 500) {
    await q.query(
      `insert into h1b_employers (name, name_key, base_key, state, fiscal_year, approvals, denials, source)
       select name, name_key, base_key, state, fiscal_year, approvals, denials, source
       from jsonb_to_recordset($1::jsonb) as t(name text, name_key text, base_key text, state text, fiscal_year int, approvals int, denials int, source text)
       on conflict (name_key, source, fiscal_year) do update
         set name = excluded.name, state = excluded.state, approvals = excluded.approvals, denials = excluded.denials`,
      [JSON.stringify(all.slice(i, i + 500))],
    );
  }
  return all.length;
}
