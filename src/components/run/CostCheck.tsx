"use client";

import { useState } from "react";
import { credits, postJson } from "@/lib/client";
import type { Estimate } from "@/lib/estimate";
import type { RunSummary } from "@/lib/runs";
import { Button, ErrorNote, Notice } from "../ui";

export function CostCheck({ run, onBack, onStarted, onRechecked }: { run: RunSummary; onBack: () => void; onStarted: (run: RunSummary) => void; onRechecked: (run: RunSummary) => void }) {
  const estimate = run.estimate as Estimate;
  const [caps, setCaps] = useState<Record<string, string>>(Object.fromEntries(estimate.providers.map((p) => [p.provider, String(p.suggestedCap)])));
  const [busy, setBusy] = useState<"confirm" | "recheck" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const blocked = estimate.blockers.length > 0;
  const total = estimate.providers.reduce((sum, p) => sum + (Number(caps[p.provider]) || 0), 0);
  const plan = run.plan;

  async function confirm() {
    setBusy("confirm");
    setError(null);
    try {
      const body = Object.fromEntries(Object.entries(caps).map(([k, v]) => [k, Number(v) || 0]));
      const out = await postJson<{ run: RunSummary }>(`/api/runs/${run.id}/confirm`, { caps: body });
      onStarted(out.run);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not start the search.");
      setBusy(null);
    }
  }

  async function recheck() {
    setBusy("recheck");
    setError(null);
    try {
      const out = await postJson<{ run: RunSummary; estimate: Estimate }>(`/api/runs/${run.id}/estimate`);
      setCaps(Object.fromEntries(out.estimate.providers.map((p) => [p.provider, String(p.suggestedCap)])));
      onRechecked(out.run);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not refresh the estimate.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-[1.5rem]">Cost check</h2>
        <p className="mt-1 max-w-[44rem] text-ink-soft">
          {estimate.companies} {estimate.companies === 1 ? "company" : "companies"}, up to {plan.maxPerCompany} {plan.maxPerCompany === 1 ? "person" : "people"} each, aiming for {plan.targetContacts} contacts. These are your own credits with each source.
        </p>
      </div>

      {estimate.blockers.map((b) => (
        <Notice key={b} tone="stop" title="This search cannot start yet">
          {b}
        </Notice>
      ))}
      {estimate.warnings.length ? (
        <Notice tone="warn" title="Before you start">
          <ul className="list-disc space-y-0.5 pl-5">
            {estimate.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Notice>
      ) : null}

      {estimate.lines.length ? (
        <div className="overflow-x-auto">
          <table className="sheet">
            <thead>
              <tr>
                <th>Step</th>
                <th>Source</th>
                <th className="text-right">Likely</th>
                <th className="text-right">At most</th>
                <th>How it is counted</th>
              </tr>
            </thead>
            <tbody>
              {estimate.lines.map((l, i) => (
                <tr key={i}>
                  <td>{l.label}</td>
                  <td>{estimate.providers.find((p) => p.provider === l.provider)?.label ?? l.provider}</td>
                  <td className="text-right">{credits(l.expected)}</td>
                  <td className="text-right">{credits(l.max)}</td>
                  <td className="text-ink-soft">{l.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {estimate.providers.length ? (
        <div>
          <h3 className="text-[1.1rem]">Hard cap for this run</h3>
          <p className="mb-2 max-w-[44rem] text-ink-soft">The run stops spending on a source the moment its cap would be passed, and keeps everything found up to then. Lower a cap to spend less.</p>
          <div className="overflow-x-auto">
            <table className="sheet">
              <thead>
                <tr>
                  <th>Source</th>
                  <th className="text-right">Likely</th>
                  <th className="text-right">At most</th>
                  <th className="text-right">You have</th>
                  <th>Cap for this run</th>
                </tr>
              </thead>
              <tbody>
                {estimate.providers.map((p) => (
                  <tr key={p.provider}>
                    <td className="font-semibold">{p.label}</td>
                    <td className="text-right">{credits(p.expected)}</td>
                    <td className="text-right">{credits(p.max)}</td>
                    <td className="text-right">{p.available === null ? <span className="text-ink-soft" title={p.availableNote ?? ""}>not reported</span> : p.available.toLocaleString()}</td>
                    <td className="yours w-[11rem]">
                      <label className="sr-only" htmlFor={`cap-${p.provider}`}>
                        Cap for {p.label}
                      </label>
                      <input
                        id={`cap-${p.provider}`}
                        type="number"
                        min={0}
                        step={0.5}
                        className="w-24 bg-transparent font-semibold"
                        value={caps[p.provider] ?? ""}
                        onChange={(e) => setCaps({ ...caps, [p.provider]: e.target.value })}
                      />{" "}
                      {p.unit}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="mt-2 space-y-1">
            {estimate.providers
              .filter((p) => p.warning)
              .map((p) => (
                <li key={p.provider} className="text-warn">
                  {p.warning}
                </li>
              ))}
          </ul>
          <p className="mt-2 text-ink-soft">
            People already in your cache from earlier searches cost nothing.
            {estimate.usesAi ? " Fit scoring uses your Claude key: a handful of short requests." : " No Claude key is connected, so fit is scored from job titles with fixed rules."}
          </p>
        </div>
      ) : null}

      <div className="border-t border-ink pt-4">
        <p className="max-w-[44rem] text-[1.05rem] font-semibold">Nothing that spends credits runs until you click Confirm. This run can spend at most {credits(total)} credits in total.</p>
        <div className="mt-3">
          <ErrorNote error={error} />
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button kind="primary" busy={busy === "confirm"} disabled={blocked} onClick={confirm}>
            Confirm and start the search
          </Button>
          <Button onClick={onBack}>Back to the plan</Button>
          <Button busy={busy === "recheck"} onClick={recheck}>
            Refresh balances
          </Button>
        </div>
      </div>
    </div>
  );
}
