/**
 * Demo data. Every company here is invented and uses the reserved ".example" domain, so
 * nothing in demo mode can be mistaken for, or sent to, a real person.
 */

export type DemoCompany = {
  id: string;
  name: string;
  domain: string;
  type: "startup" | "big_tech" | "bank" | "consulting";
  country: "United States" | "Canada";
  headcount: number;
  industry: string;
  tags: string[];
  pattern: "first.last" | "flast" | "firstlast" | "first_last" | "f.last";
  catchAll: boolean;
  h1b: boolean;
};

export type DemoPerson = {
  id: string;
  companyId: string;
  first: string;
  last: string;
  title: string;
  city: string;
  state: string;
  country: string;
  linkedin: string;
  /** What Apollo "knows": an address, or nothing. */
  apolloEmail: string | null;
  apolloStatus: "verified" | "unverified" | "extrapolated" | null;
  /** The address Hunter can find (may exist when Apollo has none). */
  hunterEmail: string | null;
  hunterInferred: boolean;
  /** Whether Hunter's Domain Search lists this person. */
  hunterListed: boolean;
  verify: "valid" | "invalid" | "accept_all" | "unknown";
};

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const STARTUP_A = ["Lumen", "Vector", "Quill", "Tessel", "Nimbus", "Harbor", "Kestrel", "Marlow", "Juniper", "Orbit", "Cinder", "Fathom", "Glint", "Halcyon", "Ibis", "Larch", "Mosaic", "Northwind", "Opal", "Pylon", "Rill", "Sable", "Tundra", "Umbra", "Verge", "Willow", "Yarrow", "Zephyr", "Alder", "Brindle", "Cobalt", "Drift", "Ember", "Fjord", "Garnet", "Heron", "Indigo", "Jasper", "Kelp", "Lattice"];
const STARTUP_B = ["AI", "Labs", "Robotics", "Intelligence", "Systems", "ML", "Data", "Compute"];
const BIGTECH = ["Obsidian Search", "Lighthouse Cloud", "Sequoia Devices", "Ridgeline Software", "Copperfield Systems", "Tidewater Networks", "Skylark Mobility", "Ironclad Security", "Silverlake Commerce", "Highland Semiconductors", "Meridian Cloud", "Atlas Devices", "Pinnacle Search", "Summit Social", "Granite Software", "Beacon Chips", "Cascade Commerce", "Horizon Streaming", "Keystone Networks", "Redwood Mobility", "Sterling Databases", "Titan Semiconductors", "Polar Payments", "Monarch Devices", "Evergreen Enterprise", "Arcadia Gaming", "Solstice Cloud", "Vanguard Robotics", "Crestline Security", "Bluewater Systems"];
const BANKS = ["Dominion Trust Bank", "Maple Leaf Financial", "Great Lakes Bank", "Laurentian Capital", "Pacific Crest Bank", "Hudson Valley Trust", "Prairie Financial", "Atlantic Union Bank", "Cedar Capital Markets", "Northern Shield Bank", "Bayfront Financial", "Heritage Royal Bank", "Granville Securities", "Oakmont Capital", "Rideau Investment Bank"];
const CONSULTING = ["Brightwater Consulting", "Stonebridge Advisory", "Lakeshore Partners", "Ironwood Strategy", "Clearpath Consulting", "Fairmount Advisory", "Greystone Partners", "Tamarack Consulting", "Windrose Strategy", "Kingsway Advisory", "Elmhurst Partners", "Seabrook Consulting", "Thornhill Advisory", "Ashgrove Partners", "Bellwether Consulting"];

const FIRST = ["Avery", "Jordan", "Priya", "Mateo", "Hannah", "Wei", "Fatima", "Lucas", "Sofia", "Daniel", "Aisha", "Noah", "Chloe", "Ethan", "Mei", "Omar", "Grace", "Liam", "Zara", "Caleb", "Nadia", "Owen", "Leila", "Marcus", "Ines", "Tariq", "Elena", "Kofi", "Maya", "Simon", "Rhea", "Dylan", "Amara", "Felix", "Yuki", "Andre", "Clara", "Hugo", "Naomi", "Victor", "Tessa", "Rohan", "Camille", "Jonah", "Anika", "Miles", "Selin", "Gabriel", "Esme", "Kiran"];
const LAST = ["Whitfield", "Okafor", "Lindqvist", "Marchetti", "Nakamura", "Abernathy", "Castellanos", "Dubois", "Eriksen", "Fitzgerald", "Goldberg", "Haddad", "Iyer", "Jankowski", "Kowalczyk", "Lachance", "Mbeki", "Novak", "Oyelaran", "Petrov", "Quintero", "Rasmussen", "Sandoval", "Thackeray", "Underhill", "Vasquez", "Wojcik", "Xiong", "Yamamoto", "Zielinski", "Beaumont", "Carmichael", "Delacroix", "Easton", "Fairbanks", "Gallagher", "Holloway", "Ingram", "Jarvis", "Kensington", "Lockhart", "Montague", "Northcott", "Pemberton", "Radcliffe", "Sinclair", "Trevino", "Vanderberg", "Westbrook", "Yardley"];

const US_CITIES: Array<[string, string]> = [["San Francisco", "California"], ["New York", "New York"], ["Seattle", "Washington"], ["Austin", "Texas"], ["Boston", "Massachusetts"], ["Chicago", "Illinois"]];
const CA_CITIES: Array<[string, string]> = [["Toronto", "Ontario"], ["Vancouver", "British Columbia"], ["Montreal", "Quebec"], ["Waterloo", "Ontario"]];

/** Titles, weighted. Some are deliberately off-target to exercise the filters. */
const TITLES: Array<[string, number]> = [
  ["University Recruiter", 10],
  ["Campus Recruiter", 8],
  ["Senior University Recruiter", 5],
  ["University Relations Manager", 3],
  ["Early Careers Recruiter", 7],
  ["Early Talent Program Manager", 4],
  ["Technical Recruiter", 8],
  ["Senior Technical Recruiter, AI", 4],
  ["Talent Acquisition Partner", 8],
  ["Recruiter", 6],
  ["Recruiting Coordinator", 5],
  ["Head of Talent", 2],
  ["Sales Recruiter", 4],
  ["Campus Recruiter, Finance", 3],
  ["University Recruiting Intern", 2],
  ["HR Business Partner", 4],
];

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function pick<T>(rand: () => number, list: T[]): T {
  return list[Math.floor(rand() * list.length)];
}

function weighted(rand: () => number): string {
  const total = TITLES.reduce((s, [, w]) => s + w, 0);
  let r = rand() * total;
  for (const [t, w] of TITLES) {
    r -= w;
    if (r <= 0) return t;
  }
  return TITLES[0][0];
}

function localPart(pattern: DemoCompany["pattern"], first: string, last: string): string {
  const f = first.toLowerCase();
  const l = last.toLowerCase();
  switch (pattern) {
    case "first.last":
      return `${f}.${l}`;
    case "flast":
      return `${f[0]}${l}`;
    case "firstlast":
      return `${f}${l}`;
    case "first_last":
      return `${f}_${l}`;
    default:
      return `${f[0]}.${l}`;
  }
}

function build() {
  const rand = mulberry32(20261205);
  const companies: DemoCompany[] = [];
  const patterns: DemoCompany["pattern"][] = ["first.last", "first.last", "flast", "firstlast", "first_last", "f.last"];

  const add = (name: string, type: DemoCompany["type"], headcount: number, industry: string, tags: string[]) => {
    const country = rand() < 0.3 ? "Canada" : "United States";
    companies.push({
      id: `org_${(companies.length + 1).toString(16).padStart(6, "0")}`,
      name: `${name} (demo)`,
      domain: `${slug(name)}.example`,
      type,
      country,
      headcount,
      industry,
      tags,
      pattern: pick(rand, patterns),
      catchAll: rand() < 0.1,
      // Roughly what real data looks like: most large US employers have sponsored, small ones often have not.
      h1b: country === "United States" ? rand() < (type === "startup" ? 0.55 : 0.9) : rand() < 0.25,
    });
  };

  for (let i = 0; i < 60; i++) {
    const name = `${STARTUP_A[i % STARTUP_A.length]} ${STARTUP_B[(i * 3 + Math.floor(i / STARTUP_A.length)) % STARTUP_B.length]}`;
    add(name, "startup", 20 + Math.floor(rand() * 400), "artificial intelligence", ["artificial intelligence", "machine learning", "software"]);
  }
  BIGTECH.forEach((n) => add(n, "big_tech", 12_000 + Math.floor(rand() * 150_000), "software", ["software", "internet", "information technology", "artificial intelligence"]));
  BANKS.forEach((n) => add(n, "bank", 2000 + Math.floor(rand() * 60_000), "banking", ["banking", "financial services"]));
  CONSULTING.forEach((n) => add(n, "consulting", 300 + Math.floor(rand() * 20_000), "management consulting", ["management consulting", "consulting"]));

  const people: DemoPerson[] = [];
  const usedNames = new Set<string>();
  for (const c of companies) {
    const n = c.type === "startup" ? 10 + Math.floor(rand() * 7) : c.type === "big_tech" ? 16 + Math.floor(rand() * 13) : 10 + Math.floor(rand() * 9);
    for (let i = 0; i < n; i++) {
      let first = pick(rand, FIRST);
      let last = pick(rand, LAST);
      for (let tries = 0; usedNames.has(`${first} ${last}`) && tries < 20; tries++) {
        first = pick(rand, FIRST);
        last = pick(rand, LAST);
      }
      usedNames.add(`${first} ${last}`);
      const sameCountry = rand() < 0.85;
      const inCanada = sameCountry ? c.country === "Canada" : c.country !== "Canada";
      const [city, state] = pick(rand, inCanada ? CA_CITIES : US_CITIES);
      const roll = rand();
      const normal = `${localPart(c.pattern, first, last)}@${c.domain}`;
      let apolloEmail: string | null = normal;
      let apolloStatus: DemoPerson["apolloStatus"] = "verified";
      let hunterEmail: string | null = normal;
      let hunterInferred = false;
      let verify: DemoPerson["verify"] = c.catchAll ? "accept_all" : "valid";
      if (roll < 0.14) {
        // Apollo has nothing; Hunter can sometimes work the address out from the pattern.
        apolloEmail = null;
        apolloStatus = null;
        hunterEmail = rand() < 0.5 ? normal : null;
        hunterInferred = true;
        verify = c.catchAll ? "accept_all" : rand() < 0.6 ? "valid" : "unknown";
      } else if (roll < 0.22) {
        apolloStatus = "unverified";
        verify = c.catchAll ? "accept_all" : rand() < 0.5 ? "valid" : "unknown";
      } else if (roll < 0.25) {
        verify = "invalid";
      } else if (roll < 0.28) {
        // A two-letter address, the kind that deserves a second look.
        apolloEmail = `${first[0]}${last[0]}@${c.domain}`.toLowerCase();
        hunterEmail = apolloEmail;
      } else if (roll < 0.31 && c.headcount >= 1000) {
        apolloEmail = `${first.toLowerCase()}@${c.domain}`;
        hunterEmail = apolloEmail;
      } else if (roll < 0.34) {
        apolloStatus = "extrapolated";
        verify = c.catchAll ? "accept_all" : "unknown";
      }
      people.push({
        id: `per_${(people.length + 1).toString(16).padStart(8, "0")}`,
        companyId: c.id,
        first,
        last,
        title: weighted(rand),
        city,
        state,
        country: inCanada ? "Canada" : "United States",
        linkedin: `https://www.linkedin.com/in/${slug(`${first} ${last}`)}-demo${people.length + 1}`,
        apolloEmail,
        apolloStatus,
        hunterEmail,
        hunterInferred,
        hunterListed: rand() < 0.55,
        verify,
      });
    }
  }
  return { companies, people };
}

let cache: ReturnType<typeof build> | null = null;

export function demoData() {
  return (cache ??= build());
}

/** Fake H-1B rows for the demo companies marked as sponsors. */
export function demoH1bRows(): Array<{ name: string; state: string; fiscalYear: number; approvals: number; denials: number }> {
  const rand = mulberry32(7);
  return demoData()
    .companies.filter((c) => c.h1b)
    .map((c) => ({
      name: `${c.name.replace(" (demo)", "").toUpperCase()} ${c.type === "bank" ? "N.A." : c.type === "consulting" ? "LLP" : "INC"}`,
      state: c.country === "Canada" ? "NY" : "CA",
      fiscalYear: 2025,
      approvals: 3 + Math.floor(rand() * (c.headcount > 5000 ? 900 : 40)),
      denials: Math.floor(rand() * 4),
    }));
}
