"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect } from "react";
import { CONNECT_CHANNEL, PROVIDER_NAMES } from "@/lib/providers/names";
import { Button, Notice } from "./ui";

export function Connected() {
  const q = useSearchParams();
  const provider = q.get("provider") ?? "";
  const name = PROVIDER_NAMES[provider] ?? "The site";
  const error = q.get("error");
  const status = q.get("status");
  const connected = !error || status === "problem";

  useEffect(() => {
    // Tell the Connect page in the other tab, so it shows "Connected" straight away.
    try {
      const channel = new BroadcastChannel(CONNECT_CHANNEL);
      channel.postMessage({ provider, connected });
      channel.close();
    } catch {
      /* older browsers: the Connect page also checks when it gets focus */
    }
    if (connected && !error && window.opener) {
      const t = setTimeout(() => window.close(), 1500);
      return () => clearTimeout(t);
    }
  }, [provider, connected, error]);

  return (
    <div className="mt-6 space-y-5">
      {error && status !== "problem" ? (
        <>
          <h1 className="text-[1.75rem] leading-tight">{name} is not connected</h1>
          <Notice tone="stop">{error}</Notice>
        </>
      ) : status === "problem" ? (
        <>
          <h1 className="text-[1.75rem] leading-tight">You are signed in to {name}, but it needs attention</h1>
          <Notice tone="warn">{error}</Notice>
        </>
      ) : (
        <>
          <h1 className="text-[1.75rem] leading-tight">{name} is connected</h1>
          <p className="text-ink-soft">You can close this tab and go back to ScraperStudent. The list there already shows {name} as connected.</p>
        </>
      )}
      <div className="flex flex-wrap items-center gap-4">
        <Button kind="primary" onClick={() => window.close()}>
          Close this tab
        </Button>
        <Link href="/" className="font-semibold">
          Back to ScraperStudent
        </Link>
      </div>
    </div>
  );
}
