"use client";

import Link from "next/link";
import { formatWhen } from "@/lib/client";
import type { RunSummary } from "@/lib/runs";
import { Mark } from "./ui";

export type RunListItem = Omit<RunSummary, "plan" | "estimate" | "planNotes" | "disabled">;

export function StatusMark({ status }: { status: RunSummary["status"] }) {
  switch (status) {
    case "draft":
      return <Mark tone="muted">Not started</Mark>;
    case "queued":
    case "running":
      return <Mark tone="info">Running</Mark>;
    case "completed":
      return <Mark tone="ok">Finished</Mark>;
    case "cancelled":
      return <Mark tone="warn">Cancelled</Mark>;
    default:
      return <Mark tone="stop">Failed</Mark>;
  }
}

export function RunsTable({ runs, onDelete }: { runs: RunListItem[]; onDelete?: (run: RunListItem) => void }) {
  return (
    <div className="overflow-x-auto">
      <table className="sheet">
        <thead>
          <tr>
            <th>Search</th>
            <th>Status</th>
            <th className="text-right">Emails</th>
            <th className="text-right">No email</th>
            <th className="text-right">Skipped</th>
            <th>Created</th>
            {onDelete ? <th aria-label="Actions" /> : null}
          </tr>
        </thead>
        <tbody>
          {runs.map((r) => (
            <tr key={r.id}>
              <td className="max-w-[26rem]">
                <Link href={`/runs/${r.id}`} className="font-semibold">
                  {r.planName}
                </Link>
                {r.findMore ? <span className="ml-2 text-ink-soft">(find more)</span> : null}
                {r.isDemo ? <span className="ml-2 text-ink-soft">(demo)</span> : null}
                <p className="truncate text-ink-soft" title={r.requestText}>
                  {r.requestText}
                </p>
              </td>
              <td>
                <StatusMark status={r.status} />
              </td>
              <td className="text-right">{r.status === "draft" ? "" : (r.counts.emails_found ?? 0)}</td>
              <td className="text-right">{r.status === "draft" ? "" : (r.counts.no_email ?? 0)}</td>
              <td className="text-right">{r.status === "draft" ? "" : (r.counts.skipped ?? 0)}</td>
              <td className="whitespace-nowrap">{formatWhen(r.createdAt)}</td>
              {onDelete ? (
                <td className="text-right">
                  {["queued", "running"].includes(r.status) ? null : (
                    <button type="button" onClick={() => onDelete(r)} className="font-semibold text-stop hover:underline">
                      Delete
                    </button>
                  )}
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
