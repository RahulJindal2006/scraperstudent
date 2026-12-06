/**
 * Job-title logic: which titles to search for, which results to keep, and how well a
 * title fits. Pure functions; no provider or database access.
 */
import type { Plan, RecruiterType } from "./schema";

type Group = {
  /** Phrases sent to the people-search APIs. */
  search: string[];
  test: (t: string) => boolean;
  base: number;
};

const has = (t: string, re: RegExp) => re.test(t);
const hasWord = (t: string, w: string) => new RegExp(`\\b${w.replace(/[^a-z0-9&]/g, "")}\\b`).test(t);

const RECRUITING_WORD = /\b(recruit\w*|talent|sourc(er|ing)|staffing|hiring)\b/;
const PROGRAM_WORD = /\b(relations|programs?|partnerships?|outreach)\b/;
const CAMPUS_WORD = /\b(university|campus|college|student|students|intern|interns|internship|internships|co-?op)\b/;
const EARLY_WORD =
  /\b(early[- ]?(talent|careers?|in[- ]careers?|professionals?)|emerging[- ]talent|new[- ]?grad(uate)?s?|graduate|entry[- ]level)\b/;
const TECH_WORD =
  /\b(technical|tech|engineering|engineer|product|software|ai|ml|machine learning|data|r&d|research|design|hardware)\b/;

const GROUPS: Record<Exclude<RecruiterType, "hiringManagers">, Group> = {
  university: {
    search: [
      "university recruiter",
      "campus recruiter",
      "university recruiting",
      "campus recruiting",
      "university relations",
      "university programs",
    ],
    test: (t) => has(t, CAMPUS_WORD) && (has(t, RECRUITING_WORD) || has(t, PROGRAM_WORD)),
    base: 100,
  },
  earlyTalent: {
    search: ["early talent", "early careers", "early career recruiter", "emerging talent", "new grad recruiter", "graduate recruiter"],
    test: (t) => has(t, EARLY_WORD) && (has(t, RECRUITING_WORD) || has(t, PROGRAM_WORD) || /\b(lead|manager|partner|specialist)\b/.test(t)),
    base: 95,
  },
  technicalRecruiter: {
    search: ["technical recruiter", "engineering recruiter", "product recruiter", "technical sourcer"],
    test: (t) => has(t, TECH_WORD) && has(t, /\b(recruit\w*|sourc(er|ing)|talent)\b/),
    base: 80,
  },
  talentAcquisition: {
    search: ["talent acquisition", "recruiter", "talent partner", "recruiting manager"],
    test: (t) => has(t, /\b(talent acquisition|recruit(er|ing|ment)|sourcer|talent (partner|scout|advisor|manager|lead|specialist)|head of talent)\b/),
    base: 60,
  },
  coordinator: {
    search: ["recruiting coordinator", "talent acquisition coordinator", "recruitment coordinator"],
    test: (t) => has(t, /\b(coordinator|scheduler)\b/) && has(t, /\b(recruit\w*|talent|interview|candidate)\b/),
    base: 40,
  },
};

/** Functions a recruiter may hire for that are outside most students' target roles. */
const OFF_FOCUS: Array<{ re: RegExp; label: string }> = [
  { re: /\bsales\b/, label: "sales" },
  { re: /\b(finance|financial|accounting|audit|tax)\b/, label: "finance" },
  { re: /\b(supply[- ]chain|logistics|warehouse|fulfil?lment|procurement)\b/, label: "supply chain" },
  { re: /\b(retail|store|stores)\b/, label: "retail" },
  { re: /\bmarketing\b/, label: "marketing" },
  { re: /\blegal\b/, label: "legal" },
  { re: /\b(nurs\w*|clinical|healthcare|physician|medical)\b/, label: "healthcare" },
  { re: /\b(manufacturing|production|plant)\b/, label: "manufacturing" },
  { re: /\b(customer (service|support|success))\b/, label: "customer support" },
  { re: /\b(executive (search|recruit\w*)|leadership recruit\w*)\b/, label: "executive hiring" },
  { re: /\b(hourly|seasonal|driver|drivers|field)\b/, label: "hourly / field roles" },
  { re: /\bg&a\b/, label: "G&A" },
];

const GROUP_ORDER: Array<keyof typeof GROUPS> = ["university", "earlyTalent", "coordinator", "technicalRecruiter", "talentAcquisition"];

function focusText(plan: Pick<Plan, "roleFocus">): string {
  return plan.roleFocus.join(" ").toLowerCase();
}

type Focus = { direct: string[]; all: string[] };

/**
 * Words that show a title is about the student's target roles. "direct" words come straight
 * from the role focus ("ai", "product"); the rest are close relatives ("technical" for
 * "engineering") that count for less.
 */
function focusWords(plan: Pick<Plan, "roleFocus">): Focus {
  const text = focusText(plan);
  const stop = new Set(["and", "or", "of", "the", "in", "for", "intern", "interns", "internship", "internships", "roles", "role", "management", "manager"]);
  const direct = new Set(text.split(/[^a-z&]+/).filter((w) => w.length >= 2 && !stop.has(w)));
  if (/\b(pm|apm)\b/.test(text)) direct.add("product");
  const all = new Set(direct);
  if (/\b(ai|ml|machine learning|artificial intelligence)\b/.test(text)) ["ai", "ml", "machine", "learning"].forEach((w) => all.add(w));
  if (/\b(swe|software|engineer\w*)\b/.test(text)) ["software", "engineering", "engineer", "technical", "tech"].forEach((w) => all.add(w));
  return { direct: [...direct], all: [...all] };
}

/** Titles to send to a provider's people search, most specific first. */
export function searchTitles(plan: Pick<Plan, "recruiterTypes" | "roleFocus">): string[] {
  const out: string[] = [];
  for (const key of Object.keys(GROUPS) as Array<keyof typeof GROUPS>) {
    if (plan.recruiterTypes[key]) out.push(...GROUPS[key].search);
  }
  if (plan.recruiterTypes.hiringManagers) out.push(...hiringManagerTitles(plan));
  return [...new Set(out)];
}

export function hiringManagerTitles(plan: Pick<Plan, "roleFocus">): string[] {
  const text = focusText(plan);
  const out: string[] = [];
  if (/\b(pm|product)\b/.test(text)) out.push("director of product", "head of product", "group product manager", "product lead");
  if (/\b(ai|ml|machine learning|artificial intelligence)\b/.test(text)) out.push("machine learning manager", "head of ai", "director of machine learning", "ai engineering manager");
  if (/\b(swe|software|engineer\w*)\b/.test(text) || !out.length) out.push("engineering manager", "director of engineering");
  return out;
}

export type TitleVerdict =
  | { keep: true; score: number; group: RecruiterType }
  | { keep: false; reason: string };

/**
 * Decide whether a title belongs in this plan and how well it fits.
 * Higher scores are kept first when a company has more people than the per-company cap.
 */
export function judgeTitle(rawTitle: string | null | undefined, plan: Pick<Plan, "recruiterTypes" | "roleFocus">): TitleVerdict {
  const t = (rawTitle ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!t) return { keep: false, reason: "No job title" };

  // People who are interns or students themselves, not the people who hire them:
  // "Software Engineer Intern", "University Recruiting Intern", "Recruiting Co-op".
  const isJunior =
    /\b(intern|co-?op|student|trainee|apprentice)\s*(?:\(|-|,|\/|$)/.test(t) ||
    (/\b(intern|co-?op|student|trainee|apprentice)\b/.test(t) && !RECRUITING_WORD.test(t) && !PROGRAM_WORD.test(t));
  if (isJunior) return { keep: false, reason: "Is an intern or student, not a recruiter" };

  const focus = focusWords(plan);
  const text = focusText(plan);
  const inFocus = focus.all.some((w) => hasWord(t, w));
  const directFocus = focus.direct.some((w) => hasWord(t, w));

  // A title belongs to the most specific kind it matches, checked in this order.
  const kind = GROUP_ORDER.find((key) => GROUPS[key].test(t)) ?? null;
  let best: { score: number; group: RecruiterType } | null = null;
  if (kind && plan.recruiterTypes[kind]) best = { score: GROUPS[kind].base, group: kind };
  // A technical recruiter is still a recruiter when only general recruiters were asked for.
  else if (kind === "technicalRecruiter" && plan.recruiterTypes.talentAcquisition) best = { score: GROUPS.talentAcquisition.base, group: "talentAcquisition" };

  if (!best && !kind && plan.recruiterTypes.hiringManagers) {
    const managerial = /\b(head|director|vp|vice president|lead|manager|principal|chief)\b/.test(t);
    if (managerial && inFocus) best = { score: 50, group: "hiringManagers" };
  }

  if (!best) {
    if (kind) return { keep: false, reason: "Recruiter type not selected in the plan" };
    return { keep: false, reason: "Not a recruiting title" };
  }

  if (best.group !== "hiringManagers") {
    for (const off of OFF_FOCUS) {
      if (!off.re.test(t)) continue;
      // Kept when the user's role focus is that very function ("finance interns").
      const asked = off.re.test(text);
      if (!asked && !directFocus) return { keep: false, reason: `Recruits for ${off.label}, outside your role focus` };
    }
  }

  let score = best.score;
  if (inFocus) score += 6;
  if (directFocus) score += 3;
  if (/\b(manager|lead|head|director|principal)\b/.test(t)) score += 3;
  if (/\b(assistant|contract|contractor|agency|rpo)\b/.test(t)) score -= 8;
  return { keep: true, score, group: best.group };
}

export type Fit = "High" | "Medium" | "Low";

/** Fit from the title alone. Used when no Claude key is available, and as the fallback. */
export function heuristicFit(group: RecruiterType | null | undefined, title: string | null | undefined, plan: Pick<Plan, "roleFocus">): { fit: Fit; reason: string } {
  const t = (title ?? "").toLowerCase();
  const inFocus = focusWords(plan).direct.some((w) => hasWord(t, w));
  switch (group) {
    case "university":
      return { fit: "High", reason: "University / campus recruiting title: this team hires interns." };
    case "earlyTalent":
      return { fit: "High", reason: "Early-careers title: usually covers interns and new grads." };
    case "technicalRecruiter":
      return inFocus
        ? { fit: "High", reason: "Recruits for technical roles in your target area." }
        : { fit: "Medium", reason: "Technical recruiter; may not own intern hiring." };
    case "talentAcquisition":
      return { fit: "Medium", reason: "General recruiter; can point you to the intern team." };
    case "coordinator":
      return { fit: "Low", reason: "Coordinator: supports recruiters rather than owning roles." };
    case "hiringManagers":
      return { fit: "Medium", reason: "Hiring manager in your target function, not a recruiter." };
    default:
      return { fit: "Low", reason: "Title is only loosely related to recruiting for your roles." };
  }
}
