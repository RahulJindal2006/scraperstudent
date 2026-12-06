"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { del, getJson } from "@/lib/client";
import { RunsTable, type RunListItem } from "./RunsTable";
import { Button, Dialog, ErrorNote, Loading } from "./ui";

export function History() {
  const [runs, setRuns] = useState<RunListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<RunListItem | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    getJson<{ runs: RunListItem[] }>("/api/runs")
      .then((d) => setRuns(d.runs))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Could not load your searches."));
  }, []);
  useEffect(load, [load]);

  async function confirmDelete() {
    if (!target) return;
    setBusy(true);
    try {
      await del(`/api/runs/${target.id}`);
      setTarget(null);
      load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not delete the search.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <h1 className="text-[1.9rem]">History</h1>
      <p className="max-w-[46rem] text-ink-soft">
        Every search you have run. Open one to export it again, mark people as emailed, or use Find more to get new people for the same plan.
      </p>
      <ErrorNote error={error} />
      {runs === null ? (
        <Loading />
      ) : runs.length === 0 ? (
        <p>
          No searches yet. <Link href="/">Start one</Link>.
        </p>
      ) : (
        <RunsTable runs={runs} onDelete={setTarget} />
      )}
      <Dialog
        open={Boolean(target)}
        title="Delete this search?"
        onClose={() => setTarget(null)}
        actions={
          <>
            <Button onClick={() => setTarget(null)}>Keep it</Button>
            <Button kind="danger" busy={busy} onClick={confirmDelete}>
              Delete search
            </Button>
          </>
        }
      >
        <p>
          <strong>{target?.planName}</strong> and its results and log will be deleted. People you marked as emailed stay on your Already Contacted list.
        </p>
      </Dialog>
    </div>
  );
}
