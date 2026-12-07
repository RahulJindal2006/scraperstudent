"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { getJson, postJson } from "@/lib/client";
import { EXAMPLE_REQUESTS } from "@/lib/plan/schema";
import type { ProviderState } from "@/lib/providers/keys";
import { readyToSearch } from "@/lib/providers/ready";
import type { RunSummary } from "@/lib/runs";
import { useMe } from "./AppShell";
import { ConnectAccounts } from "./ConnectAccounts";
import { RunsTable, type RunListItem } from "./RunsTable";
import { Button, ErrorNote, Loading, Notice, Section } from "./ui";

type View = "connect" | "search";

/** "Look around first" lasts for this browser session only, so the next visit starts with connecting again. */
const LOOK_AROUND = "scraperstudent.lookAround";

function lookingAround(): boolean {
  try {
    return window.sessionStorage.getItem(LOOK_AROUND) === "1";
  } catch {
    return false;
  }
}

function rememberLookingAround() {
  try {
    window.sessionStorage.setItem(LOOK_AROUND, "1");
  } catch {
    // Storage can be unavailable (private windows, strict settings). The choice still holds for this page.
  }
}

/**
 * The home screen. Until a source that can find recruiters is connected, it opens on
 * "Connect your accounts"; after that it is the request box.
 */
export function NewSearch() {
  const router = useRouter();
  const me = useMe();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<ProviderState[] | null>(null);
  // Where this visit starts, decided each time the source list is loaded...
  const [entry, setEntry] = useState<View | null>(null);
  // ...and what the user has chosen since, which wins. Connecting a source does not move
  // the screen on its own: the user presses "Next" when they have connected all they want.
  const [choice, setChoice] = useState<View | null>(null);
  const [runs, setRuns] = useState<RunListItem[] | null>(null);

  const reloadProviders = useCallback(async () => {
    const d = await getJson<{ providers: ProviderState[] }>("/api/providers");
    setProviders(d.providers);
  }, []);

  useEffect(() => {
    let live = true;
    getJson<{ providers: ProviderState[] }>("/api/providers")
      .then((d) => {
        if (!live) return;
        setProviders(d.providers);
        setEntry(readyToSearch(d.providers) || lookingAround() ? "search" : "connect");
      })
      .catch(() => {
        // The request box still works without the source list; the plan screen reports what is missing.
        if (live) setEntry("search");
      });
    getJson<{ runs: RunListItem[] }>("/api/runs")
      .then((d) => {
        if (live) setRuns(d.runs);
      })
      .catch(() => {
        if (live) setRuns([]);
      });
    return () => {
      live = false;
    };
  }, []);

  async function read() {
    setBusy(true);
    setError(null);
    try {
      const { run } = await postJson<{ run: RunSummary }>("/api/runs", { request: text });
      router.push(`/runs/${run.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not read the request.");
      setBusy(false);
    }
  }

  const view = choice ?? entry;
  // Wait for the account details too, so the demo instructions do not flash in after the real ones.
  if (view === null || (view === "connect" && me === null)) return <Loading what="Loading" />;

  if (view === "connect" && providers) {
    return (
      <ConnectAccounts
        providers={providers}
        demo={me?.demoMode ?? false}
        onChanged={(p) => setProviders((list) => (list ?? []).map((x) => (x.id === p.id ? p : x)))}
        onRefresh={reloadProviders}
        onNext={() => setChoice("search")}
        onSkip={() => {
          rememberLookingAround();
          setChoice("search");
        }}
      />
    );
  }

  const notReady = providers !== null && !readyToSearch(providers);
  const using = (providers ?? []).filter((p) => p.connected && p.status !== "error" && p.id !== "anthropic").map((p) => p.label);

  return (
    <div className="space-y-9">
      <div>
        {using.length ? (
          <p className="mb-3 text-[0.95rem] text-ink-soft">
            Searching with {using.join(", ")}.{" "}
            <button type="button" onClick={() => setChoice("connect")} className="font-semibold text-link hover:underline">
              Change sites
            </button>
          </p>
        ) : null}
        <h1 className="text-[2.1rem] leading-tight">Who do you want to reach?</h1>
        <p className="mt-2 max-w-[44rem] text-[1.05rem] text-ink-soft">
          Describe the recruiters you are looking for in plain English. You will see the search plan and what it will cost before anything runs.
        </p>

        {notReady ? (
          <div className="mt-4">
            <Notice tone="warn" title="No account that can find recruiters is connected yet">
              You can write a request and review its plan, but a search cannot run until you{" "}
              <button type="button" onClick={() => setChoice("connect")} className="font-semibold text-link underline hover:no-underline">
                connect your accounts
              </button>
              .
            </Notice>
          </div>
        ) : null}

        <div className="mt-5">
          <label htmlFor="request" className="sr-only">
            Your request
          </label>
          <textarea
            id="request"
            rows={5}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="For example: university recruiters at AI startups in the US and Canada, 100 contacts, max 3 per company."
            className="field text-[1.08rem] leading-relaxed"
          />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          <Button kind="primary" onClick={read} busy={busy} disabled={text.trim().length < 8}>
            Read my request
          </Button>
          <span className="text-ink-soft">Nothing is searched and no credits are spent at this step.</span>
        </div>
        <div className="mt-3">
          <ErrorNote error={error} />
        </div>

        <div className="mt-7">
          <h2 className="text-[1.05rem]">Or start from an example</h2>
          <ul className="mt-2 divide-y divide-rule border-y border-rule">
            {EXAMPLE_REQUESTS.map((ex) => (
              <li key={ex}>
                <button type="button" onClick={() => setText(ex)} className="block w-full px-1 py-2.5 text-left leading-snug hover:bg-wash">
                  {ex}
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <Section title="Recent searches" aside={runs && runs.length > 6 ? <Link href="/history">See all {runs.length}</Link> : null}>
        {runs === null ? <p className="text-ink-soft">Loading…</p> : runs.length === 0 ? <p className="text-ink-soft">Your searches will be listed here.</p> : <RunsTable runs={runs.slice(0, 6)} />}
      </Section>
    </div>
  );
}
