"use client";

import type { ProviderState } from "@/lib/providers/keys";
import { readyToSearch } from "@/lib/providers/ready";
import { ProviderRow } from "./ProviderRow";
import { Button, Mark, Notice } from "./ui";

/** The two sources a first search needs. The rest are optional and sit behind a disclosure. */
const FIRST = ["apollo", "hunter"];

/**
 * The first screen a new user sees. Searches run through the user's own accounts with each
 * data source, so connecting them comes before anything else.
 *
 * Each source is connected the way the source itself allows outside apps in: the user signs
 * in on that source's site and brings back the key it issues. This app does not sign in to
 * those sites and does not read their pages.
 */
export function ConnectAccounts({
  providers,
  demo,
  onChanged,
  onStart,
  onSkip,
}: {
  providers: ProviderState[];
  demo: boolean;
  onChanged: (p: ProviderState) => void;
  onStart: () => void;
  onSkip: () => void;
}) {
  const first = FIRST.map((id) => providers.find((p) => p.id === id)).filter((p): p is ProviderState => Boolean(p));
  const rest = providers.filter((p) => !FIRST.includes(p.id));
  const ready = readyToSearch(providers);
  // Working connections that still cannot find people: a plan that blocks search, or only helper sources.
  const working = providers.filter((p) => p.connected && p.status !== "error" && p.id !== "anthropic");
  const stuck = working.length > 0 && !ready;
  const searchers = working.filter((p) => p.capabilities.includes("people"));
  const hunter = providers.find((p) => p.id === "hunter");
  const several = searchers.length > 1;
  const restConnected = rest.filter((p) => p.connected).length;

  return (
    <div className="space-y-7">
      <div>
        <h1 className="text-[2.1rem] leading-tight">Connect your accounts</h1>
        <p className="mt-2 max-w-[46rem] text-[1.05rem] text-ink-soft">
          ScraperStudent searches through your own account with each data source, so this comes first. For each one: sign in on their site with your email, copy the key they give you, and paste it here. You only do this once.
        </p>
      </div>

      <ul className="border-t border-rule">
        {first.map((p) => (
          <ProviderRow key={p.id} provider={p} demo={demo} onChanged={onChanged} />
        ))}
      </ul>

      <details className="group">
        <summary className="cursor-pointer font-semibold text-link hover:underline">
          More sources, and Claude for reading your requests{restConnected ? ` (${restConnected} connected)` : " (all optional)"}
        </summary>
        <ul className="mt-3 border-t border-rule">
          {rest.map((p) => (
            <ProviderRow key={p.id} provider={p} demo={demo} onChanged={onChanged} />
          ))}
        </ul>
      </details>

      {stuck ? (
        <Notice tone="warn" title="Connected, but nothing here can search for recruiters yet">
          {searchers.length
            ? `${searchers.map((p) => p.label).join(" and ")} ${several ? "are" : "is"} connected, but ${several ? "they report" : "it reports"} that people search is not available to you. The reason is in ${several ? "their rows" : "its row"} above.`
            : "What is connected so far helps with emails and shared inboxes. Apollo and Hunter are the main sources that find people."}
          {hunter && !hunter.connected ? (demo ? " Connect Hunter as well to carry on." : " Connecting Hunter is the quickest way forward: its free plan includes API access.") : null}
        </Notice>
      ) : null}

      <div className="border-t border-ink pt-4">
        <p className="max-w-[46rem] text-[1.05rem]">
          {ready ? (
            <>
              <Mark tone="ok">Ready</Mark> <span className="ml-1">Next you describe who you want to reach. Nothing is searched or spent until you confirm the cost.</span>
            </>
          ) : stuck ? (
            "One more connection, and you can start searching."
          ) : (
            "Connect Apollo or Hunter to start searching."
          )}
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2">
          <Button kind="primary" disabled={!ready} onClick={onStart}>
            Start searching
          </Button>
          {ready ? null : (
            <button type="button" onClick={onSkip} className="font-semibold text-link hover:underline">
              Look around first
            </button>
          )}
        </div>
        <p className="mt-5 max-w-[46rem] text-[0.93rem] leading-snug text-ink-soft">
          Why a key and not just your login? These services let outside apps in only through their API. Signing in as you and reading their pages would mean handing this app your passwords, and Apollo, for one, blocks accounts for that kind of automated use. Keys are stored encrypted, and you can replace or remove any of them in Settings.
        </p>
      </div>
    </div>
  );
}
