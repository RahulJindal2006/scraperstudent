"use client";

import { useState } from "react";
import { credits, formatWhen, postJson } from "@/lib/client";
import type { RunSummary } from "@/lib/runs";
import { Button, cx, Dialog, ErrorNote } from "../ui";

export type LogRow = { id: number; level: string; stage: string | null; message: string; at: string };
export type StageInfo = { id: string; label: string };

const SOURCE_NAMES: Record<string, string> = { apollo: "Apollo.io", hunter: "Hunter.io", signalhire: "SignalHire", pdl: "People Data Labs", outscraper: "Outscraper", zoominfo: "ZoomInfo" };

/** The five numbers the spec asks to see move: companies -> recruiters -> skipped -> emails -> verified. */
export function Counters({ run }: { run: RunSummary }) {
  const c = run.counts;
  const items = [
    { label: "Companies found", value: c.companies_found ?? 0, note: (c.companies_kept ?? 0) < (c.companies_found ?? 0) ? `${c.companies_kept ?? 0} kept` : null },
    { label: "Recruiters found", value: c.recruiters_found ?? 0, note: null },
    { label: "Skipped, already contacted", value: c.skipped ?? 0, note: (c.skipped_found_before ?? 0) > 0 ? `plus ${c.skipped_found_before} found before` : null },
    { label: "Emails found", value: c.emails_found ?? 0, note: `of ${run.plan.targetContacts} wanted` },
    { label: "Emails verified", value: c.emails_verified ?? 0, note: (c.emails_flagged ?? 0) > 0 ? `${c.emails_flagged} to double-check` : null },
  ];
  return (
    <dl className="grid grid-cols-2 border-l border-t border-rule sm:grid-cols-3 lg:grid-cols-5">
      {items.map((it) => (
        <div key={it.label} className="border-b border-r border-rule px-4 py-3">
          <dt className="leading-tight text-ink-soft">{it.label}</dt>
          <dd className="mt-1 text-[2rem] font-extrabold leading-none">{it.value.toLocaleString()}</dd>
          <dd className="mt-1 min-h-[1.2em] text-[0.9rem] text-ink-soft">{it.note}</dd>
        </div>
      ))}
    </dl>
  );
}

export function CreditsUsed({ run }: { run: RunSummary }) {
  const ids = Object.keys(run.caps).filter((id) => run.caps[id] > 0 || (run.spent[id] ?? 0) > 0);
  if (!ids.length) return null;
  return (
    <ul className="max-w-[40rem] space-y-2">
      {ids.map((id) => {
        const spent = run.spent[id] ?? 0;
        const cap = run.caps[id] ?? 0;
        const pct = cap > 0 ? Math.min(100, (spent / cap) * 100) : 0;
        return (
          <li key={id}>
            <div className="flex justify-between gap-4">
              <span className="font-semibold">{SOURCE_NAMES[id] ?? id}</span>
              <span>
                {credits(spent)} of {credits(cap)} credits used
              </span>
            </div>
            <div className="mt-1 h-2 border border-ink bg-white" role="img" aria-label={`${Math.round(pct)}% of the cap used`}>
              <div className={cx("h-full", pct >= 100 ? "bg-stop" : "bg-ink")} style={{ width: `${pct}%` }} />
            </div>
            {run.disabled[`${id}:*`] ? <p className="mt-1 text-warn">Stopped using this source: {run.disabled[`${id}:*`]}</p> : null}
          </li>
        );
      })}
    </ul>
  );
}

export function LogList({ logs, limit }: { logs: LogRow[]; limit?: number }) {
  const shown = limit ? logs.slice(-limit) : logs;
  if (!shown.length) return <p className="text-ink-soft">Nothing logged yet.</p>;
  return (
    <ol className="border-t border-rule">
      {shown.map((l) => (
        <li key={l.id} className="grid grid-cols-[5.5rem_1fr] gap-3 border-b border-rule py-1.5 leading-snug">
          <time className="text-ink-soft" dateTime={l.at}>
            {formatWhen(l.at).slice(11)}
          </time>
          <span className={cx(l.level === "error" && "font-semibold text-stop", l.level === "warn" && "text-warn")}>{l.message}</span>
        </li>
      ))}
    </ol>
  );
}

export function Progress({ run, logs, stages, onChanged }: { run: RunSummary; logs: LogRow[]; stages: StageInfo[]; onChanged: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const at = stages.findIndex((s) => s.id === run.stage);

  async function cancel() {
    setBusy(true);
    setError(null);
    try {
      await postJson(`/api/runs/${run.id}/cancel`);
      setConfirming(false);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not cancel.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-[1.5rem]">{run.cancelRequested ? "Stopping…" : (stages[at]?.label ?? "Starting")}</h2>
          <p className="mt-1 text-ink-soft">You can leave this page. The search keeps running and the results stay here.</p>
        </div>
        <Button kind="danger" onClick={() => setConfirming(true)} disabled={run.cancelRequested}>
          Cancel search
        </Button>
      </div>
      <ErrorNote error={error} />

      <Counters run={run} />

      <div className="grid gap-x-10 gap-y-6 md:grid-cols-[14rem_1fr]">
        <ol className="space-y-1">
          {stages.map((s, i) => (
            <li key={s.id} aria-current={i === at ? "step" : undefined} className={cx("flex gap-2", i === at ? "font-bold" : i < at ? "text-ink-soft" : "text-ink-soft/70")}>
              <span aria-hidden className="w-4">
                {i < at ? "✓" : i === at ? "●" : "○"}
              </span>
              {s.label}
            </li>
          ))}
        </ol>
        <div className="space-y-5">
          <CreditsUsed run={run} />
          <div>
            <h3 className="mb-1 text-[1.05rem]">What is happening</h3>
            <LogList logs={logs} limit={12} />
          </div>
        </div>
      </div>

      <Dialog
        open={confirming}
        title="Cancel this search?"
        onClose={() => setConfirming(false)}
        actions={
          <>
            <Button onClick={() => setConfirming(false)}>Keep running</Button>
            <Button kind="danger" busy={busy} onClick={cancel}>
              Cancel search
            </Button>
          </>
        }
      >
        <p>The search stops after the lookup it is on. Everything found so far is kept and can be exported. Credits already spent are not returned.</p>
      </Dialog>
    </div>
  );
}
