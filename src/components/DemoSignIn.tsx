"use client";

import { useSearchParams } from "next/navigation";
import { PROVIDER_NAMES } from "@/lib/providers/names";
import { Button, Notice } from "./ui";

/** A pretend provider sign-in page for demo mode. No real account is involved. */
export function DemoSignIn() {
  const q = useSearchParams();
  const provider = q.get("provider") ?? "";
  const state = q.get("state") ?? "";
  const name = PROVIDER_NAMES[provider] ?? provider;
  const back = (params: string) => {
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = `/api/connect/${encodeURIComponent(provider)}/callback?state=${encodeURIComponent(state)}&${params}`;
  };

  return (
    <div className="space-y-5 rounded border border-rule bg-white p-6">
      <p className="text-[1.25rem] font-extrabold tracking-tight">{name}</p>
      <h1 className="text-[1.5rem] leading-tight">Allow ScraperStudent to use your {name} account?</h1>
      <Notice tone="warn" title="Demo mode">
        This is a pretend {name} sign-in page. With demo mode switched off, this step happens on {name}&rsquo;s real site, where you sign in with your own account.
      </Notice>
      <div className="flex flex-wrap gap-3">
        <Button kind="primary" onClick={() => back("code=demo")}>
          Allow
        </Button>
        <Button onClick={() => back("error=access_denied")}>Cancel</Button>
      </div>
    </div>
  );
}
