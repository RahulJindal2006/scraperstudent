import { z } from "zod";

/** Data sources, in the order they appear in Settings by default. */
export const SOURCE_IDS = ["apollo", "hunter", "clay", "prospeo", "signalhire", "pdl", "outscraper", "zoominfo"] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

export const COMPANY_TYPES = ["startup", "big_tech", "bank", "consulting", "enterprise"] as const;
export type CompanyType = (typeof COMPANY_TYPES)[number];

export const COMPANY_TYPE_LABELS: Record<CompanyType, string> = {
  startup: "Startup",
  big_tech: "Big tech",
  bank: "Bank / finance",
  consulting: "Consulting",
  enterprise: "Large enterprise",
};

export const RECRUITER_TYPES = [
  "university",
  "earlyTalent",
  "talentAcquisition",
  "technicalRecruiter",
  "coordinator",
  "hiringManagers",
] as const;
export type RecruiterType = (typeof RECRUITER_TYPES)[number];

export const RECRUITER_TYPE_LABELS: Record<RecruiterType, string> = {
  university: "University / campus recruiters",
  earlyTalent: "Early talent / early careers",
  talentAcquisition: "Talent acquisition (general recruiters)",
  technicalRecruiter: "Technical recruiters",
  coordinator: "Recruiting coordinators",
  hiringManagers: "Hiring managers",
};

export const FUNDING_STAGES = ["Pre-seed", "Seed", "Series A", "Series B", "Series C", "Series D+", "Public"] as const;

const str = z.string().trim();
const list = z.array(str.min(1)).default([]);

export const NamedCompanySchema = z.object({
  name: str.min(1).max(120),
  domain: str.max(120).default(""),
  hqCountry: str.max(60).default(""),
  type: str.max(40).default(""),
  /** True when the company came from the AI suggestion helper, not from the user or a data source. */
  suggested: z.boolean().default(false),
});
export type NamedCompany = z.infer<typeof NamedCompanySchema>;

export const PlanSchema = z.object({
  name: str.min(1).max(80),
  companies: z.object({
    mode: z.enum(["named", "criteria"]),
    named: z.array(NamedCompanySchema).max(500).default([]),
    criteria: z
      .object({
        types: z.array(z.enum(COMPANY_TYPES)).default([]),
        industries: list,
        fundingStages: list,
        headcountMin: z.number().int().min(0).nullable().default(null),
        headcountMax: z.number().int().min(0).nullable().default(null),
        hqCountries: list,
      })
      .default({ types: [], industries: [], fundingStages: [], headcountMin: null, headcountMax: null, hqCountries: [] }),
    exclude: list,
    maxCompanies: z.number().int().min(1).max(500),
  }),
  recruiterTypes: z.object({
    university: z.boolean(),
    earlyTalent: z.boolean(),
    talentAcquisition: z.boolean(),
    technicalRecruiter: z.boolean(),
    coordinator: z.boolean(),
    hiringManagers: z.boolean().default(false),
  }),
  roleFocus: list,
  locations: z.object({ countries: list, states: list, cities: list }),
  /** required: US employers must be known H-1B sponsors. not_required / any: label only, never filter. */
  sponsorship: z.enum(["required", "not_required", "any"]),
  /** With sponsorship "required": keep US employers that could not be matched (labelled "Verify"). */
  keepUnverifiedSponsors: z.boolean().default(false),
  targetContacts: z.number().int().min(1).max(2000),
  maxPerCompany: z.number().int().min(1).max(50),
  /** Also skip other people at companies already on the Already Contacted list. */
  skipContactedCompanies: z.boolean().default(false),
  sources: z.object({
    /** Enabled sources, first to last. Used for company search, people search and the email waterfall. */
    order: z.array(z.enum(SOURCE_IDS)).default([]),
    /** Check found emails with the verification API (Hunter). */
    verify: z.boolean().default(true),
    /** Also collect shared recruiting inboxes with Outscraper (labelled as generic). */
    genericInboxes: z.boolean().default(false),
  }),
});
export type Plan = z.infer<typeof PlanSchema>;

export function defaultMaxCompanies(target: number, maxPerCompany: number): number {
  return Math.max(5, Math.min(300, Math.ceil((target / Math.max(1, maxPerCompany)) * 1.5)));
}

export function emptyPlan(order: SourceId[] = []): Plan {
  return PlanSchema.parse({
    name: "New search",
    companies: { mode: "criteria", named: [], exclude: [], maxCompanies: defaultMaxCompanies(100, 3) },
    recruiterTypes: {
      university: true,
      earlyTalent: true,
      talentAcquisition: true,
      technicalRecruiter: false,
      coordinator: false,
      hiringManagers: false,
    },
    roleFocus: [],
    locations: { countries: [], states: [], cities: [] },
    sponsorship: "any",
    targetContacts: 100,
    maxPerCompany: 3,
    sources: { order, verify: true, genericInboxes: false },
  });
}

export const EXAMPLE_REQUESTS = [
  "University and early-talent recruiters at AI startups and big tech companies that hire product management or AI engineering interns. US or Canada. US companies must sponsor H-1B. 200 contacts, max 4 per company.",
  "Campus recruiters at the big Canadian banks and at consulting firms in Toronto. 60 contacts, max 3 per company.",
  "Technical recruiters at Series A to C AI startups in San Francisco and New York hiring machine learning interns. 80 contacts, max 2 per company.",
  "Early-careers recruiters at Shopify, Stripe, Databricks, Figma and Notion. Max 5 per company.",
];
