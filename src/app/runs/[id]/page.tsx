import { Suspense } from "react";
import { AppShell } from "@/components/AppShell";
import { RunWorkspace } from "@/components/run/RunWorkspace";

export default function RunPage({ params }: { params: Promise<{ id: string }> }) {
  return (
    <AppShell wide section="search">
      <Suspense fallback={<p className="py-6 text-ink-soft">Loading this search…</p>}>
        <RunWorkspace params={params} />
      </Suspense>
    </AppShell>
  );
}
