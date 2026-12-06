# ScraperStudent

Find recruiter emails from a plain-English request and export them to Excel.

You type something like:

> University and early-talent recruiters at AI startups and big tech companies that hire product management or AI engineering interns. US or Canada. US companies must sponsor H-1B. 200 contacts, max 4 per company.

The app turns that into a search plan you can edit, shows what it will cost in each data source's credits, and only then (after you click Confirm) finds companies, finds recruiters, gets and verifies work emails, removes anyone you have already emailed, and gives you a formatted Excel tracker.

Each user signs in to their own account and uses their own API keys. The app never resells data: every lookup is paid for with that user's credits, through the provider's official API.

## Try it in two minutes (demo mode)

No accounts or API keys needed. Demo mode replaces Apollo and Hunter with a local stand-in that answers with invented companies and people on `.example` domains.

```bash
npm install
cp .env.demo .env.local
npm run dev
```

Open http://localhost:3000. The first screen is **Connect your accounts**: press *Use the demo key* for Apollo and Hunter, connect each, then press *Start searching* and pick the first example. Other demo keys show the awkward cases: `demo-apollo-free` (people search blocked by plan), `demo-apollo-low` (30 credits), `demo-hunter-free` (25 credits).

Demo data lives in `.data/` (a local PGlite database). Delete that folder to start again.

## Run it for real (Vercel)

You need the code in a GitHub repository, a Supabase project (database and login), a Vercel project (hosting) and an Inngest account (background jobs). All four have free plans.

1. **Supabase.** Create a project and keep the database password you choose (letters and numbers only keeps the connection string simple). Then press *Connect* at the top of the dashboard and copy three things:
   - the **Transaction pooler** connection string (port 6543), with your password in place of `[YOUR-PASSWORD]`. The "Direct connection" string does not work from Vercel;
   - the **project URL** (`https://....supabase.co`);
   - the **publishable key** (`sb_publishable_...`; also under *Settings > API Keys*).
2. **Sign-up emails.** Supabase's built-in email service only delivers to your own team's addresses, a couple of messages an hour. For a personal copy, open *Authentication > Sign In / Providers > Email* and switch off **Confirm email**: accounts then work the moment they are created. For a copy other people will use, keep it on, set up custom SMTP, and under *Authentication > URL Configuration* set the Site URL to your app's address and add `https://YOUR-APP/auth/confirm` to the redirect URLs.
3. **Vercel.** At vercel.com/new import the repository and, **before pressing Deploy**, add these environment variables (they are read at build time, so a change later needs a redeploy):

   | Variable | Value |
   | --- | --- |
   | `DATABASE_URL` | the Transaction pooler connection string |
   | `NEXT_PUBLIC_SUPABASE_URL` | the project URL |
   | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | the publishable key |
   | `ENCRYPTION_KEY` | any long random text, for example from `openssl rand -hex 32`. It encrypts the account keys users save. Do not change it later |
   | `ANTHROPIC_API_KEY` (optional) | a shared Claude key. Users can also add their own in Settings |
   | `DEMO_MODE` (optional) | `1` to try the app with pretend Apollo and Hunter accounts and invented data. Remove it and redeploy to go real; demo data is kept apart and never appears in real runs |

   The tables are created automatically the first time the app talks to the database. To do it yourself instead, run `npm run db:migrate`, or paste `supabase/migrations/0001_init.sql` into the Supabase SQL editor.
4. **Inngest.** Searches run as background jobs, so this is what lets a search start (everything up to the cost check works without it).
   - In Vercel, open the project's *Settings > Deployment Protection* and switch off **Vercel Authentication**. Vercel otherwise puts its own login in front of each deployment's address, which also keeps Inngest out. The app has its own login, so nothing is exposed.
   - Create an Inngest account and install its Vercel integration (app.inngest.com, *Settings > Integrations > Vercel*) for this project. It adds `INNGEST_EVENT_KEY` and `INNGEST_SIGNING_KEY`.
   - Redeploy in Vercel (*Deployments > ... > Redeploy*) so the app picks the two keys up and registers itself with Inngest.
5. **Open the app.** Create your account, then follow *Connect your accounts* (step 7 below). A yellow "Setup is not finished" bar at the top names anything still missing (the encryption key, or Inngest). If the database setting is wrong, the page says what the database answered.
6. **US visa sponsorship data.** Download the files below and load them into the same database from your own machine:

   ```bash
   # .env.local must contain the production DATABASE_URL for this step
   npm run h1b:import -- ~/Downloads/h1b_datahubexport-2024.csv
   npm run h1b:import -- ~/Downloads/LCA_Disclosure_Data_FY2024_Q4.xlsx --year 2024
   ```

   - USCIS H-1B Employer Data Hub files: https://www.uscis.gov/archive/h-1b-employer-data-hub-files
   - Department of Labor LCA disclosure data: https://www.dol.gov/agencies/eta/foreign-labor/performance

   Until this is done every US employer is labelled "Verify" and searches that require sponsorship cannot filter. Importing a file again replaces its numbers.
7. **Your accounts.** Sign in. The first screen is *Connect your accounts*: for Apollo and for Hunter, press *Open ... and sign in* (their own site, in a new tab), copy the API key shown there, paste it into the yellow field and press *Connect*. For Apollo, create the key with *Set as master key* switched on; without it Apollo refuses people search. When one source that can find people is connected, *Start searching* unlocks. Connections can be changed later in Settings.

   The app never asks for the passwords to those sites and never signs in to them or reads their pages: it only uses the key each service issues for outside apps. That is the "official API only" rule, and it is also what keeps accounts from being blocked. (The one exception is the experimental ZoomInfo source: ZoomInfo's own API signs in with an API user's name and password instead of a key.)

Running your own copy locally without Supabase is also possible: `AUTH_MODE=dev` gives a single local user with no login, and `DATABASE_URL=pglite://.data/local` keeps the data in a folder. That mode refuses to start on Vercel.

## How a search runs

| Stage | What happens | Costs credits? |
| --- | --- | --- |
| A. Companies | Your named list, or a company search on the first source that can do it | Apollo: 1 per page. Hunter: free |
| B. Sponsorship | Each company is matched against the loaded H-1B data and labelled | No |
| C. Recruiters | People search per company, by title and location. Off-target titles (sales, finance, interns...) are dropped | Apollo: free. Hunter: 1 per company, used only when the company is still short |
| D. Dedupe | By the source's id, LinkedIn URL, name + company domain, email | No |
| E. Already contacted | Everyone is checked against your list **before** anything is spent on them | No |
| F. Emails | Sources are asked in your order; the first email wins and its source is recorded. People already in your cache cost nothing | Apollo: 1. Hunter: 1 |
| G. Final check | Exact check against your list again, now that addresses are known | No |
| H. Verify | Hunter's verifier, plus flags for very short addresses, shared inboxes, domain mismatch, catch-all | Hunter: 0.5 |
| I. Fit | High / Medium / Low with a one-line reason (Claude, or title rules without a key) | Claude tokens |
| J. Export | Excel workbook (four sheets) or CSV | No |

The job runs as many short steps, each of which saves its progress, so it survives serverless time limits, can be cancelled at any point, and keeps partial results.

### The rules, and where they are enforced

- **Nobody on Already Contacted is ever returned.** Checked before credits are spent (`src/lib/pipeline/people.ts`, stage E), straight after any lookup that reveals who someone is (`src/lib/pipeline/emails.ts`) and once more at the end (`src/lib/pipeline/finish.ts`). Matching logic: `src/lib/contacted/match.ts`.
- **No spending without a shown estimate and your confirmation.** A run is a draft until `confirmRun` (`src/lib/runs.ts`); the only calls before that are free balance checks.
- **Never past the cap.** `RunCtx.canSpend` (`src/lib/pipeline/context.ts`) is asked before every call that can cost credits, with that call's highest possible cost.
- **Cache everything.** People, emails, verification results and search answers are kept per user (`src/lib/people.ts`, `src/lib/cache.ts`); a source already asked about a person is not asked again.
- **Work emails and public professional info only.** Personal webmail addresses are discarded, never stored. Runs, contacts and list entries can all be deleted.
- **Every email shows its source; nothing is invented.** Addresses a provider derived from a pattern are labelled "Guessed – unverified". Addresses that fail verification are moved to "No Email Found".
- **A failing or plan-blocked source is logged in plain English and the run carries on** (`RunCtx.call`).

## Data sources

Only official APIs are used. Nothing here scrapes logged-in pages, drives a browser or works around bot protection.

| Source | Used for | Good to know |
| --- | --- | --- |
| Apollo.io | Company search, people search, email reveal | API search and reveal need a paid plan or a free account registered with a work email; otherwise Apollo answers 403 and the app says so and moves on. People search returns hidden surnames ("Hu***n") and no LinkedIn URL, so the pre-credit check for those people works on first name + surname pattern + company |
| Hunter.io | Company search (free), people by domain, email finder, default verifier | The free plan returns at most 10 people per domain |
| SignalHire | Email from a LinkedIn URL; people search if SignalHire support has enabled it | Answers through a callback, so the app needs a public address. Always asked last |
| People Data Labs | Optional people search and email lookup | Bills every record returned; free plans hide the actual addresses |
| Outscraper | Optional shared recruiting inboxes (careers@...) | Always labelled generic and flagged |
| ZoomInfo | Optional people search and email lookup | Off unless a key is added. Written from the public docs and **not tested against a live account** |

Clay is left out of this version (no simple official API for this job). Outreach.io is an export target for a later phase, not a data source.

## Tests

```bash
npm test          # 107 tests, about a minute
npm run typecheck
npm run lint
```

The tests run the real adapters and the whole pipeline against the local Apollo and Hunter stand-in (`src/lib/sandbox`), on an in-memory database. They cover the three "definition of done" checks from the spec (the example request producing the workbook; five pasted people never coming back and costing nothing; a re-uploaded tracker adding exactly the rows marked as contacted), the spending rules, cancel, Find more, Include anyway, a plan-blocked source, per-user privacy, the H-1B file readers and the SignalHire callback.

To run the same tests against a real Postgres through the production driver, point `TEST_DATABASE_URL` at a **throwaway** database (it is wiped between tests):

```bash
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/scraperstudent_test npm test
```

### What has not been tested against the real thing

The build environment had no network access to the providers, Supabase, Inngest or Vercel. So:

- **Apollo and Hunter adapters** are written from their current API documentation and tested against stand-ins that mimic the documented requests and responses. The first run with real keys is the real test; start with a small target and a low cap.
- **SignalHire, People Data Labs, Outscraper, ZoomInfo** adapters are written from documentation and have unit tests only where noted. ZoomInfo is the least certain.
- **Supabase login, Inngest and a Vercel deployment** are wired up as documented but have not been exercised.
- **The H-1B readers** were tested on small files built in each official layout, not on the full government downloads.
- **Claude calls** (request reading, fit scoring, company suggestions) were tested with a fake model; the request format follows the current structured-output documentation.

## Project layout

```
src/app                 pages and API routes (Next.js App Router)
src/components          the interface
src/lib/plan            plan schema, request parsing, job-title rules
src/lib/providers       one adapter per data source, key storage
src/lib/pipeline        the run: stages A to J, caps, the step runner
src/lib/contacted       Already Contacted: parsing, matching, storage
src/lib/export.ts       the Excel workbook and CSV
src/lib/h1b*.ts         sponsorship matching and file readers
src/lib/sandbox         demo / test stand-in for Apollo and Hunter
src/lib/db              database layer and schema
scripts                 h1b:import, db:migrate, db:sql
tests                   the test suite
```

## Not in this version

Planned for a later phase, as in the spec: Gmail Sent sync into Already Contacted, personalised drafts to Gmail, export to Outreach, scheduled weekly runs.
