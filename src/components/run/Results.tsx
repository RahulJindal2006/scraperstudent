"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
import { credits, getJson, localDate, postJson } from "@/lib/client";
import { EMAIL_FLAG_LABELS, type EmailFlag } from "@/lib/normalize";
import type { CompanyView, ContactView, RunSummary } from "@/lib/runs";
import { Button, cx, Dialog, ErrorNote, Mark, Notice } from "../ui";
import { LogList, type LogRow } from "./Progress";

const STATUSES = ["Not contacted", "Emailed", "Follow-up sent", "Replied", "Interview", "Not interested", "Bounced"];
const SOURCE_NAMES: Record<string, string> = { apollo: "Apollo.io", hunter: "Hunter.io", signalhire: "SignalHire", pdl: "People Data Labs", outscraper: "Outscraper", zoominfo: "ZoomInfo" };
const FIT_RANK: Record<string, number> = { High: 0, Medium: 1, Low: 2 };

type Tab = "emails" | "noemail" | "skipped" | "companies" | "log";
type SortKey = "fit" | "name" | "company" | "check" | "country";

function CheckMark({ c }: { c: ContactView }) {
  const label = c.emailCheck ?? "Not checked";
  const tone = label === "Verified" ? "ok" : label === "Likely" ? "info" : label === "Invalid" ? "stop" : label === "Not checked" ? "muted" : "warn";
  const flags = (c.emailFlags as EmailFlag[]).map((f) => EMAIL_FLAG_LABELS[f] ?? f);
  return (
    <div>
      <Mark tone={tone}>{label}</Mark>
      {flags.length ? <p className="text-[0.87rem] leading-tight text-warn">{flags.join(". ")}</p> : null}
    </div>
  );
}

function Person({ c }: { c: ContactView }) {
  return (
    <div>
      <p className="font-semibold">{c.name}</p>
      <p className="leading-tight text-ink-soft">{c.title}</p>
    </div>
  );
}

export function Results({ run, logs, live, onChanged }: { run: RunSummary; logs: LogRow[]; live: boolean; onChanged: () => void }) {
  const router = useRouter();
  const [contacts, setContacts] = useState<ContactView[] | null>(null);
  const [companies, setCompanies] = useState<CompanyView[]>([]);
  const [tab, setTab] = useState<Tab>("emails");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [text, setText] = useState("");
  const [fit, setFit] = useState("");
  const [check, setCheck] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "fit", dir: 1 });
  const [confirm, setConfirm] = useState<null | { kind: "remove" | "delete" } | { kind: "include"; lines: Array<{ label: string; credits: number }> }>(null);

  const load = useCallback(async () => {
    try {
      const d = await getJson<{ contacts: ContactView[]; companies: CompanyView[] }>(`/api/runs/${run.id}/contacts`);
      setContacts(d.contacts);
      setCompanies(d.companies);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the results.");
    }
  }, [run.id]);

  // Load once (and again when the run's status changes), then keep polling while it is running.
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const poll = live ? setInterval(() => void load(), 4000) : null;
    return () => {
      clearTimeout(first);
      if (poll) clearInterval(poll);
    };
  }, [load, live, run.status]);

  const groups = useMemo(() => {
    const all = contacts ?? [];
    return {
      emails: all.filter((c) => c.status === "found" && c.email),
      noemail: all.filter((c) => c.status === "no_email"),
      skipped: all.filter((c) => c.status === "skipped"),
    };
  }, [contacts]);

  const visibleEmails = useMemo(() => {
    const q = text.trim().toLowerCase();
    const rows = groups.emails.filter(
      (c) =>
        (!q || [c.name, c.title, c.company, c.email, c.country].some((v) => (v ?? "").toLowerCase().includes(q))) &&
        (!fit || c.fit === fit) &&
        (!check || (check === "flagged" ? c.emailCheck === "Risky" || (c.emailCheck ?? "").startsWith("Guessed") : c.emailCheck === check)),
    );
    const value = (c: ContactView): string | number =>
      sort.key === "fit" ? (FIT_RANK[c.fit ?? ""] ?? 3) : sort.key === "name" ? c.name : sort.key === "company" ? c.company : sort.key === "check" ? (c.emailCheck ?? "") : (c.country ?? "");
    return [...rows].sort((a, b) => {
      const x = value(a);
      const y = value(b);
      const primary = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
      return primary * sort.dir || a.company.localeCompare(b.company) || a.name.localeCompare(b.name);
    });
  }, [groups.emails, text, fit, check, sort]);

  const chosen = [...selected];
  const includable = groups.skipped.filter((c) => c.canInclude);
  const chosenIncludable = chosen.filter((id) => includable.some((c) => c.id === id));

  function toggleRow(id: string, on: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function act(action: string, body: Record<string, unknown>, done: (out: Record<string, number>) => string) {
    setBusy(action);
    setError(null);
    setNote(null);
    try {
      const out = await postJson<Record<string, number>>(`/api/runs/${run.id}/contacts`, { action, ...body });
      setNote(done(out));
      setSelected(new Set());
      setConfirm(null);
      await load();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work.");
    } finally {
      setBusy(null);
    }
  }

  async function askInclude() {
    setBusy("include_cost");
    setError(null);
    try {
      const out = await postJson<{ lines: Array<{ label: string; credits: number }> }>(`/api/runs/${run.id}/contacts`, { action: "include_cost", ids: chosenIncludable });
      setConfirm({ kind: "include", lines: out.lines });
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work.");
    } finally {
      setBusy(null);
    }
  }

  async function findMore() {
    setBusy("find_more");
    setError(null);
    try {
      const out = await postJson<{ run: RunSummary }>(`/api/runs/${run.id}/find-more`);
      router.push(`/runs/${out.run.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start Find more.");
      setBusy(null);
    }
  }

  async function update(c: ContactView, patch: { outreachStatus?: string; notes?: string }) {
    setContacts((list) => (list ?? []).map((x) => (x.id === c.id ? { ...x, ...patch } : x)));
    try {
      await postJson(`/api/runs/${run.id}/contacts`, { action: "update", id: c.id, ...patch });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save that change.");
      void load();
    }
  }

  const sortHeader = (key: SortKey, label: string) => (
    <th aria-sort={sort.key === key ? (sort.dir === 1 ? "ascending" : "descending") : undefined}>
      <button type="button" onClick={() => setSort((s) => ({ key, dir: s.key === key && s.dir === 1 ? -1 : 1 }))} className="hover:underline">
        {label}
        <span aria-hidden>{sort.key === key ? (sort.dir === 1 ? " ▲" : " ▼") : ""}</span>
      </button>
    </th>
  );

  if (!contacts) return error ? <ErrorNote error={error} /> : <p className="py-6 text-ink-soft">Loading results…</p>;

  const tabs: Array<{ id: Tab; label: string; count?: number }> = [
    { id: "emails", label: "Emails", count: groups.emails.length },
    { id: "noemail", label: "No email found", count: groups.noemail.length },
    { id: "skipped", label: "Skipped", count: groups.skipped.length },
    { id: "companies", label: "Companies", count: companies.filter((c) => c.status === "active").length },
    { id: "log", label: "Log" },
  ];
  const finished = !live;
  const allVisibleSelected = visibleEmails.length > 0 && visibleEmails.every((c) => selected.has(c.id));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="tablist" aria-label="Results" className="flex flex-wrap gap-1">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => {
                setTab(t.id);
                setSelected(new Set());
              }}
              className={cx("rounded-[3px] px-3 py-1.5 font-semibold", tab === t.id ? "bg-ink text-white" : "hover:bg-wash")}
            >
              {t.label}
              {t.count !== undefined ? <span className={cx("ml-1.5 font-normal", tab === t.id ? "text-white/80" : "text-ink-soft")}>{t.count}</span> : null}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          <a href={`/api/runs/${run.id}/export?format=xlsx&date=${localDate()}`} className={cx("inline-flex rounded-[3px] border border-ink bg-ink px-3.5 py-2 font-semibold text-white hover:bg-head hover:no-underline", !groups.emails.length && !groups.noemail.length && "pointer-events-none opacity-50")}>
            Export to Excel
          </a>
          <a href={`/api/runs/${run.id}/export?format=csv&date=${localDate()}`} className="inline-flex rounded-[3px] border border-ink bg-white px-3.5 py-2 font-semibold text-ink hover:bg-wash hover:no-underline">
            CSV
          </a>
          {finished ? (
            <Button busy={busy === "find_more"} onClick={findMore} title="Same plan again, skipping everyone already found">
              Find more
            </Button>
          ) : null}
        </div>
      </div>

      <ErrorNote error={error} />
      {note ? <Notice tone="ok">{note}</Notice> : null}

      {tab === "emails" ? (
        <>
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[14rem] flex-1">
              <label htmlFor="filter" className="mb-1 block font-semibold">
                Filter
              </label>
              <input id="filter" type="search" className="field" placeholder="Name, title, company, email or country" value={text} onChange={(e) => setText(e.target.value)} />
            </div>
            <div>
              <label htmlFor="fit" className="mb-1 block font-semibold">
                Fit
              </label>
              <select id="fit" className="field" value={fit} onChange={(e) => setFit(e.target.value)}>
                <option value="">Any</option>
                <option>High</option>
                <option>Medium</option>
                <option>Low</option>
              </select>
            </div>
            <div>
              <label htmlFor="check" className="mb-1 block font-semibold">
                Email check
              </label>
              <select id="check" className="field" value={check} onChange={(e) => setCheck(e.target.value)}>
                <option value="">Any</option>
                <option>Verified</option>
                <option>Likely</option>
                <option value="flagged">Flagged to double-check</option>
              </select>
            </div>
          </div>

          <div className="flex min-h-[2.4rem] flex-wrap items-center gap-2">
            <span className="text-ink-soft">
              {visibleEmails.length === groups.emails.length ? `${groups.emails.length} people` : `${visibleEmails.length} of ${groups.emails.length} people`}
              {chosen.length ? `, ${chosen.length} selected` : ""}
            </span>
            {chosen.length ? (
              <>
                <Button small kind="primary" busy={busy === "mark_emailed"} onClick={() => act("mark_emailed", { ids: chosen, date: localDate() }, (o) => `Marked as emailed. ${o.added} added to your Already Contacted list${o.existing ? `, ${o.existing} already on it` : ""}.`)}>
                  Mark as emailed
                </Button>
                <Button small onClick={() => setConfirm({ kind: "remove" })}>
                  Remove from results
                </Button>
                <Button small kind="danger" onClick={() => setConfirm({ kind: "delete" })}>
                  Delete their data
                </Button>
              </>
            ) : null}
          </div>

          {groups.emails.length === 0 ? (
            <p className="py-4 text-ink-soft">{live ? "Emails will appear here as they are found." : "This search found no emails. The Log tab says what limited it."}</p>
          ) : (
            <div className="max-h-[70vh] overflow-auto border border-rule">
              <table className="sheet">
                <thead>
                  <tr>
                    <th className="w-8">
                      <input type="checkbox" aria-label="Select all shown" className="h-4 w-4 accent-white" checked={allVisibleSelected} onChange={(e) => setSelected(e.target.checked ? new Set(visibleEmails.map((c) => c.id)) : new Set())} />
                    </th>
                    {sortHeader("name", "Name and title")}
                    {sortHeader("company", "Company")}
                    <th>Email</th>
                    {sortHeader("check", "Email check")}
                    {sortHeader("fit", "Fit")}
                    {sortHeader("country", "Country and US visa sponsorship")}
                    <th>Outreach status</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleEmails.map((c) => (
                    <tr key={c.id}>
                      <td>
                        <input type="checkbox" aria-label={`Select ${c.name}`} className="h-4 w-4 accent-ink" checked={selected.has(c.id)} onChange={(e) => toggleRow(c.id, e.target.checked)} />
                      </td>
                      <td className="w-[15%]">
                        <Person c={c} />
                        {c.linkedin ? (
                          <a href={c.linkedin} target="_blank" rel="noreferrer" className="text-[0.87rem]">
                            LinkedIn
                          </a>
                        ) : null}
                      </td>
                      <td className="w-[12%]">{c.company}</td>
                      <td className="w-[19%] break-words">
                        <a href={`mailto:${c.email}`}>{c.email}</a>
                        <p className="text-[0.87rem] text-ink-soft">from {SOURCE_NAMES[c.emailSource ?? ""] ?? c.emailSource ?? "unknown"}</p>
                      </td>
                      <td className="w-[13%]">
                        <CheckMark c={c} />
                      </td>
                      <td className="w-[16%]">
                        <span className="font-semibold">{c.fit ?? ""}</span>
                        <p className="text-[0.87rem] leading-tight text-ink-soft">{c.fitReason}</p>
                      </td>
                      <td className="w-[15%]" title={c.sponsorshipEvidence ?? ""}>
                        {c.country ?? ""}
                        <p className="text-[0.87rem] leading-tight text-ink-soft">{c.sponsorship}</p>
                      </td>
                      <td className="yours w-[10%]">
                        <select aria-label={`Outreach status for ${c.name}`} className="max-w-full bg-transparent font-semibold" value={c.outreachStatus} onChange={(e) => update(c, { outreachStatus: e.target.value })}>
                          {STATUSES.map((s) => (
                            <option key={s}>{s}</option>
                          ))}
                        </select>
                        {c.dateEmailed ? <p className="text-[0.87rem] text-ink-soft">{c.dateEmailed}</p> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : null}

      {tab === "noemail" ? (
        groups.noemail.length === 0 ? (
          <p className="py-4 text-ink-soft">Nobody here: every person who was looked up had an email.</p>
        ) : (
          <div className="max-h-[70vh] overflow-auto border border-rule">
            <table className="sheet">
              <thead>
                <tr>
                  <th>Name and title</th>
                  <th>Company</th>
                  <th>Why no email</th>
                  <th>Fit</th>
                  <th>LinkedIn</th>
                </tr>
              </thead>
              <tbody>
                {groups.noemail.map((c) => (
                  <tr key={c.id}>
                    <td className="min-w-[13rem]">
                      <Person c={c} />
                    </td>
                    <td>{c.company}</td>
                    <td className="max-w-[30rem]">{c.noEmailReason}</td>
                    <td>{c.fit}</td>
                    <td>{c.linkedin ? <a href={c.linkedin} target="_blank" rel="noreferrer">Profile</a> : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : null}

      {tab === "skipped" ? (
        groups.skipped.length === 0 ? (
          <p className="py-4 text-ink-soft">Nobody was skipped. People on your Already Contacted list, and people an earlier run already found, are listed here when they turn up.</p>
        ) : (
          <>
            <p className="max-w-[46rem] text-ink-soft">
              These people were left out, and why. Exact matches with your Already Contacted list can never be included. Matches made on a name pattern might be a different person, so you can include those anyway.
            </p>
            {includable.length ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button small kind="primary" disabled={!chosenIncludable.length || !finished} busy={busy === "include_cost"} onClick={askInclude}>
                  Include anyway{chosenIncludable.length ? ` (${chosenIncludable.length})` : ""}
                </Button>
                {!finished ? <span className="text-ink-soft">Available once the search has finished.</span> : null}
              </div>
            ) : null}
            <div className="max-h-[70vh] overflow-auto border border-rule">
              <table className="sheet">
                <thead>
                  <tr>
                    <th className="w-8" aria-label="Select" />
                    <th>Name and title</th>
                    <th>Company</th>
                    <th>Why skipped</th>
                    <th>When</th>
                  </tr>
                </thead>
                <tbody>
                  {groups.skipped.map((c) => (
                    <tr key={c.id}>
                      <td>{c.canInclude ? <input type="checkbox" aria-label={`Select ${c.name}`} className="h-4 w-4 accent-ink" checked={selected.has(c.id)} onChange={(e) => toggleRow(c.id, e.target.checked)} /> : null}</td>
                      <td className="min-w-[13rem]">
                        <Person c={c} />
                      </td>
                      <td>{c.company}</td>
                      <td className="max-w-[32rem]">
                        {c.skipReason}
                        {c.canInclude ? <p className="text-[0.87rem] text-warn">Not certain. You can include this person anyway.</p> : null}
                      </td>
                      <td className="whitespace-nowrap">{c.skipType === "found_before" ? "Found before" : c.skipStage === "G" ? "After lookup" : "Before any credit was spent"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )
      ) : null}

      {tab === "companies" ? (
        <div className="max-h-[70vh] overflow-auto border border-rule">
          <table className="sheet">
            <thead>
              <tr>
                <th>Company</th>
                <th>Domain</th>
                <th>Type</th>
                <th>HQ</th>
                <th>US visa sponsorship</th>
                <th className="text-right">With email</th>
                <th className="text-right">Without</th>
              </tr>
            </thead>
            <tbody>
              {companies.map((c) => (
                <tr key={c.domain} className={c.status === "excluded" ? "text-ink-soft" : undefined}>
                  <td className="font-semibold">{c.name}</td>
                  <td>{c.domain}</td>
                  <td>{c.companyType}</td>
                  <td>{c.hqCountry}</td>
                  <td className="max-w-[30rem]">
                    {c.status === "excluded" ? <Mark tone="muted">Left out</Mark> : c.sponsorship}
                    <p className="text-[0.87rem] leading-tight text-ink-soft">{c.status === "excluded" ? c.excludeReason : c.sponsorshipEvidence}</p>
                  </td>
                  <td className="text-right">{c.status === "excluded" ? "" : c.withEmail}</td>
                  <td className="text-right">{c.status === "excluded" ? "" : c.withoutEmail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {tab === "log" ? <LogList logs={logs} /> : null}

      <Dialog
        open={confirm?.kind === "remove"}
        title={`Remove ${chosen.length} ${chosen.length === 1 ? "person" : "people"} from these results?`}
        onClose={() => setConfirm(null)}
        actions={
          <>
            <Button onClick={() => setConfirm(null)}>Keep them</Button>
            <Button kind="primary" busy={busy === "remove"} onClick={() => act("remove", { ids: chosen }, (o) => `Removed ${o.removed} from the results.`)}>
              Remove from results
            </Button>
          </>
        }
      >
        <p>They disappear from this search and its exports. Find more will not bring them back.</p>
      </Dialog>

      <Dialog
        open={confirm?.kind === "delete"}
        title={`Delete the stored data for ${chosen.length} ${chosen.length === 1 ? "person" : "people"}?`}
        onClose={() => setConfirm(null)}
        actions={
          <>
            <Button onClick={() => setConfirm(null)}>Keep them</Button>
            <Button kind="danger" busy={busy === "delete"} onClick={() => act("delete", { ids: chosen }, (o) => `Deleted ${o.deleted} ${o.deleted === 1 ? "person" : "people"}.`)}>
              Delete their data
            </Button>
          </>
        }
      >
        <p>Their name, title, email and profile link are erased from every search and from your cache. If a later search finds them again, looking up their email will cost credits again.</p>
      </Dialog>

      <Dialog
        open={confirm?.kind === "include"}
        title={`Include ${chosenIncludable.length} skipped ${chosenIncludable.length === 1 ? "person" : "people"}?`}
        onClose={() => setConfirm(null)}
        actions={
          <>
            <Button onClick={() => setConfirm(null)}>Leave them skipped</Button>
            <Button kind="primary" busy={busy === "include_anyway"} onClick={() => act("include_anyway", { ids: chosenIncludable, confirmed: true }, (o) => `Looking up ${o.included} ${o.included === 1 ? "person" : "people"} now.`)}>
              Confirm and look them up
            </Button>
          </>
        }
      >
        <p>Looking up their emails can use up to:</p>
        <ul className="list-disc pl-5">
          {confirm?.kind === "include" && confirm.lines.length ? confirm.lines.map((l) => <li key={l.label}>{`${l.label}: ${credits(l.credits)} credits`}</li>) : <li>No credits: no connected source can look them up.</li>}
        </ul>
        <p>This run&apos;s caps are raised by exactly that much. If the revealed address turns out to be on your Already Contacted list, the person is skipped again.</p>
      </Dialog>
    </div>
  );
}
