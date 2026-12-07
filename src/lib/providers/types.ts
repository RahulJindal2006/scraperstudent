/**
 * The contract every data source implements. Adapters only talk to the provider's
 * official API. They never scrape pages, drive a browser or work around bot protection.
 *
 * Adapters do not decide whether money may be spent. The pipeline checks the run's cap
 * with `maxCost` before each call and records what the call reports as `creditsUsed`.
 */
import type { McpCaller } from "../mcp/client";
import type { CompanyType, SourceId } from "../plan/schema";

export type ProviderId = SourceId | "anthropic";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type ProviderCtx = {
  /** The pasted key. Empty when the account was connected by signing in. */
  apiKey: string;
  fetch: FetchLike;
  /** How the account was connected. */
  auth?: "key" | "oauth";
  /** The provider's official MCP server, when calls go through it (always after a sign-in). */
  mcp?: McpCaller;
  /** Public URL a provider can call back, or null when the app has no public address. */
  callbackUrl?: (token: string) => string | null;
};

export type Capability = "companies" | "people" | "email" | "verify" | "inbox";

export type CreditInfo = {
  /** Credits left for the main paid action, when the provider reports it. */
  remaining: number | null;
  /** Other balances worth showing, e.g. Hunter's separate verification pool. */
  detail?: Record<string, number | string | null>;
  unit: string;
  note?: string;
};

export type ConnectionInfo = {
  ok: boolean;
  /** The provider could not be reached, so the key was saved without being checked. */
  unreachable?: boolean;
  plan?: string | null;
  message: string;
  credits?: CreditInfo | null;
  /** Which capabilities this key can actually use, with a plain-English reason when it cannot. */
  capabilities?: Partial<Record<Capability, { ok: boolean; reason?: string }>>;
};

export type CompanyQuery = {
  /** One company type per query; the pipeline splits multi-type plans into segments. */
  type: CompanyType | null;
  industries: string[];
  fundingStages: string[];
  headcountMin: number | null;
  headcountMax: number | null;
  hqCountries: string[];
  limit: number;
  page: number;
};

export type CompanyHit = {
  name: string;
  domain: string | null;
  hqCountry?: string | null;
  headcount?: number | null;
  industry?: string | null;
  companyType?: string | null;
};

export type CompanySearchResult = { companies: CompanyHit[]; creditsUsed: number; hasMore: boolean };

export type PeopleQuery = {
  company: { name: string; domain: string };
  titles: string[];
  countries: string[];
  states: string[];
  cities: string[];
  limit: number;
};

export type PersonHit = {
  providerPersonId?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  /** Surname as returned when the source hides it, e.g. "Hu***n". */
  lastNameObfuscated?: string | null;
  fullName?: string | null;
  title?: string | null;
  linkedinUrl?: string | null;
  location?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  companyName?: string | null;
  /** Present when the search itself returned an address (Hunter Domain Search, PDL). */
  email?: string | null;
  emailStatus?: string | null;
  emailInferred?: boolean;
  /** Source says it has an address on file (Apollo's has_email). null = unknown. */
  hasEmail?: boolean | null;
};

export type PeopleSearchResult = { people: PersonHit[]; creditsUsed: number; total?: number | null };

export type EmailLookup = {
  providerPersonId?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  fullName?: string | null;
  linkedinUrl?: string | null;
  companyName?: string | null;
  companyDomain: string;
};

export type EmailResult = {
  email: string | null;
  providerStatus?: string | null;
  /** True when the provider says the address was derived from a pattern, not observed. */
  inferred?: boolean;
  /** Extra details learned by the lookup (full name, LinkedIn URL, location...). */
  person?: PersonHit;
  creditsUsed: number;
  /** Plain-English reason when no address came back. */
  reason?: string;
  /** Set when the answer arrives later through a webhook. */
  pending?: { requestId: string | null };
};

export type VerifyStatus = "valid" | "invalid" | "accept_all" | "unknown" | "webmail" | "disposable" | "pending";
export type VerifyResult = { status: VerifyStatus; score?: number | null; creditsUsed: number };

export type InboxHit = { email: string; label?: string | null };
export type InboxResult = { inboxes: InboxHit[]; creditsUsed: number };

export type ProviderMeta = {
  id: ProviderId;
  label: string;
  /** What to paste, in the Settings page's words. */
  keyLabel: string;
  keyHelp: string;
  /** The page on the provider's own site where the user signs in and finds their key. */
  connectUrl?: string;
  /** What that page is called, when it differs from the label. */
  connectName?: string;
  docsUrl: string;
  role: string;
  /** One short line for the connect list: what this site gives you. */
  finds?: string;
  /** What the free plan includes, in a few words. */
  freePlan?: string;
  /** The provider's official MCP server. With signIn, the user can connect by signing in on the provider's site. */
  mcp?: { url: string; signIn: boolean; /** Header that carries a pasted key, when the MCP server accepts keys. */ keyHeader?: string };
  /** False when the only way to connect is signing in (no key to paste). */
  keyStep?: boolean;
  optional: boolean;
  experimental?: boolean;
  capabilities: Capability[];
  creditUnit: string;
  /** Highest possible cost of one call, used for the cap check before the call is made. */
  maxCost: {
    companyPage?: number;
    peopleSearch?: (limit: number) => number;
    email?: number;
    verify?: number;
    inbox?: number;
  };
  companyPageSize?: number;
};

export interface ProviderAdapter {
  meta: ProviderMeta;
  testConnection(ctx: ProviderCtx): Promise<ConnectionInfo>;
  getCredits(ctx: ProviderCtx): Promise<CreditInfo | null>;
  searchCompanies?(ctx: ProviderCtx, q: CompanyQuery): Promise<CompanySearchResult>;
  searchPeople?(ctx: ProviderCtx, q: PeopleQuery): Promise<PeopleSearchResult>;
  /** Can this source look up an email with what is known about the person? */
  canFindEmail?(p: EmailLookup): boolean;
  findEmail?(ctx: ProviderCtx, p: EmailLookup): Promise<EmailResult>;
  /** Asynchronous variant: submit a batch, results come back through handleCallback. */
  submitEmailBatch?(ctx: ProviderCtx, items: Array<{ key: string; lookup: EmailLookup }>, token: string): Promise<{ requestId: string | null; creditsReserved: number }>;
  /** `domainOf` gives the company domain a submitted item was looked up for, so only that employer's address is kept. */
  parseCallback?(payload: unknown, domainOf: (item: string) => string | null): Array<{ item: string; status: string; result: EmailResult }>;
  verifyEmail?(ctx: ProviderCtx, email: string): Promise<VerifyResult>;
  findInboxes?(ctx: ProviderCtx, domain: string): Promise<InboxResult>;
}

export type ProviderErrorKind =
  | "auth" // key rejected
  | "plan" // the plan does not include this endpoint
  | "credits" // out of credits / quota
  | "rate_limit"
  | "bad_request"
  | "network"
  | "server"
  | "unsupported";

/** An error carrying a message written for the user, not for a developer. */
export class ProviderError extends Error {
  kind: ProviderErrorKind;
  provider: string;
  status?: number;
  retryAfterMs?: number;
  constructor(provider: string, kind: ProviderErrorKind, message: string, extra: { status?: number; retryAfterMs?: number } = {}) {
    super(message);
    this.provider = provider;
    this.kind = kind;
    this.status = extra.status;
    this.retryAfterMs = extra.retryAfterMs;
  }
  /** Errors that will not fix themselves during this run. */
  get permanent(): boolean {
    return ["auth", "plan", "credits", "unsupported"].includes(this.kind);
  }
}
