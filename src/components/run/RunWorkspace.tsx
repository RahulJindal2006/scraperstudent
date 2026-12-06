"use client";

import Link from "next/link";
import { use, useCallback, useEffect, useState } from "react";
import { ApiError, getJson } from "@/lib/client";
import type { RunSummary } from "@/lib/runs";
import { useMe } from "../AppShell";
import { StatusMark } from "../RunsTable";
import { cx, ErrorNote, Loading, Notice } from "../ui";
import { CostCheck } from "./CostCheck";
import { PlanEditor } from "./PlanEditor";
import { Counters, CreditsUsed, Progress, type LogRow, type StageInfo } from "./Progress";
import { Results } from "./Results";

type Payload = { run: RunSummary; logs: LogRow[]; stages: StageInfo[] };

const STEPS = ["Plan", "Cost check", "Search", "Results"];

export function RunWorkspace({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const me = useMe();
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [draftStep, setDraftStep] = useState<"plan" | "cost">("plan");

  const load = useCallback(async () => {
    try {
      setData(await getJson<Payload>(`/api/runs/${id}`));
      setError(null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) setMissing(true);
      else setError(e instanceof Error ? e.message : "Could not load this search.");
    }
  }, [id]);

  const status = data?.run.status;
  const live = status === "queued" || status === "running";

  // Load once, then keep polling while the search is running.
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const poll = live ? setInterval(() => void load(), 1500) : null;
    return () => {
      clearTimeout(first);
      if (poll) clearInterval(poll);
    };
  }, [live, load]);

  if (missing) {
    return (
      <Notice tone="warn" title="This search does not exist">
        It may have been deleted. <Link href="/history">See your searches</Link>.
      </Notice>
    );
  }
  if (!data) return error ? <ErrorNote error={error} /> : <Loading what="Loading this search" />;

  const { run, logs, stages } = data;
  const setRun = (next: RunSummary) => setData({ ...data, run: next });
  const step = run.status === "draft" ? (draftStep === "plan" ? 0 : 1) : live ? 2 : 3;

  return (
    <div className="space-y-6">
      <div>
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h1 className="text-[1.9rem] leading-tight">{run.planName}</h1>
          <StatusMark status={run.status} />
          {run.findMore ? <span className="text-ink-soft">Find more: skips everyone found before</span> : null}
        </div>
        <p className="mt-1 max-w-[60rem] leading-snug text-ink-soft">{run.requestText}</p>
      </div>

      <ol className="flex flex-wrap border-y border-rule" aria-label="Steps">
        {STEPS.map((label, i) => {
          const canGoBack = run.status === "draft" && i === 0 && step === 1;
          return (
            <li key={label} aria-current={i === step ? "step" : undefined} className={cx("flex items-center gap-2 py-2 pr-8", i === step ? "font-bold" : "text-ink-soft")}>
              <span className={cx("inline-flex h-6 w-6 items-center justify-center rounded-full border text-[0.85rem]", i === step ? "border-ink bg-ink text-white" : i < step ? "border-ink text-ink" : "border-rule")}>{i < step ? "✓" : i + 1}</span>
              {canGoBack ? (
                <button type="button" className="font-semibold text-link hover:underline" onClick={() => setDraftStep("plan")}>
                  {label}
                </button>
              ) : (
                label
              )}
            </li>
          );
        })}
      </ol>

      <ErrorNote error={error} />

      {run.status === "draft" && draftStep === "plan" ? (
        <PlanEditor
          key={run.id}
          run={run}
          hasAi={Boolean(me?.hasAi)}
          onChecked={(next) => {
            setRun(next);
            setDraftStep("cost");
          }}
        />
      ) : null}

      {run.status === "draft" && draftStep === "cost" && run.estimate ? (
        <CostCheck
          run={run}
          onBack={() => setDraftStep("plan")}
          onRechecked={setRun}
          onStarted={(next) => {
            setRun(next);
            void load();
          }}
        />
      ) : null}

      {live ? (
        <>
          <Progress run={run} logs={logs} stages={stages} onChanged={load} />
          <div className="border-t border-rule pt-5">
            <h2 className="mb-3 text-[1.2rem]">Results so far</h2>
            <Results run={run} logs={logs} live onChanged={load} />
          </div>
        </>
      ) : null}

      {!live && run.status !== "draft" ? (
        <>
          {run.status === "failed" ? (
            <Notice tone="stop" title="This search stopped with an error">
              {run.error ?? "See the Log tab for details."} Anything found before that is kept below.
            </Notice>
          ) : null}
          {run.status === "cancelled" ? <Notice tone="warn">You cancelled this search. Everything found before that is kept below.</Notice> : null}
          {run.status === "completed" && (run.counts.emails_found ?? 0) < run.plan.targetContacts ? (
            <Notice tone="info">
              Found {run.counts.emails_found ?? 0} of the {run.plan.targetContacts} contacts you wanted. The Log tab says what limited it: usually the number of companies, the per-company limit, or a credit cap.
            </Notice>
          ) : null}
          <Counters run={run} />
          <CreditsUsed run={run} />
          <Results run={run} logs={logs} live={false} onChanged={load} />
        </>
      ) : null}
    </div>
  );
}
