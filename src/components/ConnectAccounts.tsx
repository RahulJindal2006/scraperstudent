"use client";

import { useCallback, useEffect, useState } from "react";
import { del } from "@/lib/client";
import type { ProviderState } from "@/lib/providers/keys";
import { readyToSearch } from "@/lib/providers/ready";
import { KeyForm, SignInLink } from "./KeyForm";
import { BlockedList, creditsLine, disconnected, planLabel } from "./ProviderRow";
import { useConnectRefresh } from "./useConnectRefresh";
import { Button, ErrorNote, Mark, Notice } from "./ui";

/** Paid-only sources and Claude are kept to Settings; this list is the free sites. */
const LEFT_OUT = new Set(["zoominfo", "anthropic"]);

/** The table's columns on wider screens: site, what it finds, free plan, connection. */
const COLUMNS = "md:grid-cols-[minmax(8rem,1fr)_minmax(0,2.2fr)_minmax(0,1.6fr)_minmax(13.5rem,1.3fr)]";

/** How long the row keeps checking for a sign-in that was opened in another tab. */
const WAIT_MS = 10 * 60_000;

/**
 * The first screen after creating an account: every site ScraperStudent can search, each
 * with a Sign in button. Signing in happens on the site itself, in a new tab. When it is
 * done that tab says so and this list shows "Connected" without a reload.
 */
export function ConnectAccounts({
  providers,
  demo,
  onChanged,
  onRefresh,
  onNext,
  onSkip,
}: {
  providers: ProviderState[];
  demo: boolean;
  onChanged: (p: ProviderState) => void;
  onRefresh: () => Promise<void>;
  onNext: () => void;
  onSkip: () => void;
}) {
  // Provider id -> when its sign-in tab was opened.
  const [waiting, setWaiting] = useState<Record<string, number>>({});
  const listed = providers.filter((p) => !LEFT_OUT.has(p.id));
  const signIns = listed.filter((p) => p.signIn);
  const keyed = listed.filter((p) => !p.signIn);
  const ready = readyToSearch(providers);
  const connectedCount = listed.filter((p) => p.connected && p.status !== "error").length;
  const working = listed.filter((p) => p.connected && p.status !== "error");
  const stuck = working.length > 0 && !ready;

  const refresh = useCallback(() => {
    void onRefresh().catch(() => {});
  }, [onRefresh]);
  useConnectRefresh(refresh);

  // A row stops waiting once its account shows as freshly connected, or after a while.
  const [now, setNow] = useState(() => Date.now());
  const live: Record<string, number> = {};
  for (const [id, since] of Object.entries(waiting)) {
    const p = providers.find((x) => x.id === id);
    const tested = p?.lastTestedAt ? Date.parse(p.lastTestedAt) : 0;
    if (!(p?.connected && tested >= since - 5000) && now - since <= WAIT_MS) live[id] = since;
  }

  // While a sign-in tab is open, check every few seconds, so the row updates even when the
  // other tab cannot message this one.
  const pending = Object.keys(live).length > 0;
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => {
      setNow(Date.now());
      refresh();
    }, 3000);
    return () => clearInterval(t);
  }, [pending, refresh]);

  return (
    <div className="space-y-7">
      <div>
        <h1 className="text-[2.1rem] leading-tight">Connect the sites you have accounts with</h1>
        <p className="mt-2 max-w-[48rem] text-[1.05rem] leading-relaxed text-ink-soft">
          ScraperStudent finds recruiters and their emails through your own account on each site, using that site&rsquo;s free credits first. Press <strong className="text-ink">Sign in</strong> next to a site: it opens in a new tab, you sign in there, and this list shows <strong className="text-ink">Connected</strong>. Connect as many as you like, then press Next.
        </p>
      </div>

      <SiteTable title="Sign in with your account" providers={signIns} demo={demo} waiting={live} onChanged={onChanged} onOpened={(id) => setWaiting((w) => ({ ...w, [id]: Date.now() }))} />
      <SiteTable title="Sites that give you a key to paste" providers={keyed} demo={demo} waiting={live} onChanged={onChanged} />

      {stuck ? (
        <Notice tone="warn" title="Connected, but nothing here can find recruiters yet">
          The sites connected so far can look up emails, but none of them can search for people on your plan. Clay&rsquo;s people search is free: signing in to Clay is the quickest way forward.
        </Notice>
      ) : null}

      <div className="border-t border-ink py-4 md:sticky md:bottom-0 md:-mx-5 md:bg-paper/95 md:px-5 md:backdrop-blur">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <Button kind="primary" disabled={!ready} onClick={onNext} className="min-w-[8rem]">
            Next
          </Button>
          <p className="text-[1.02rem]">
            {ready ? (
              <>
                <Mark tone="ok">{connectedCount} connected</Mark>
                <span className="ml-2 text-ink-soft">Next you describe who you want to reach. Nothing is spent until you confirm the cost.</span>
              </>
            ) : stuck ? (
              "Connect a site that finds people (Clay, Apollo on a paid plan, or Prospeo) to continue."
            ) : (
              "Sign in to at least one site that finds people to continue. Clay is free."
            )}
          </p>
          {ready ? null : (
            <button type="button" onClick={onSkip} className="font-semibold text-link hover:underline">
              Look around first
            </button>
          )}
        </div>
      </div>

      <p className="max-w-[48rem] text-[0.93rem] leading-snug text-ink-soft">
        Your passwords are typed only on each site, never here. Signing in gives ScraperStudent the same access those sites give any connected app, through their official connection for apps; the access is stored encrypted. Disconnect any site here or in Settings, and you can also remove access from the site&rsquo;s own settings.
      </p>
    </div>
  );
}

function SiteTable({
  title,
  providers,
  demo,
  waiting,
  onChanged,
  onOpened,
}: {
  title: string;
  providers: ProviderState[];
  demo: boolean;
  waiting: Record<string, number>;
  onChanged: (p: ProviderState) => void;
  onOpened?: (id: string) => void;
}) {
  if (!providers.length) return null;
  return (
    <section aria-label={title}>
      <h2 className="mb-2 text-[1.15rem]">{title}</h2>
      <div className={`hidden ${COLUMNS} gap-x-5 bg-head px-3 py-2 text-[0.9rem] font-semibold text-white md:grid`}>
        <span>Site</span>
        <span>What it finds</span>
        <span>Free plan</span>
        <span className="sr-only">Connection</span>
      </div>
      <ul>
        {providers.map((p) => (
          <SiteRow key={p.id} provider={p} demo={demo} waitingSince={waiting[p.id]} onChanged={onChanged} onOpened={onOpened ? () => onOpened(p.id) : undefined} />
        ))}
      </ul>
    </section>
  );
}

function SiteRow({
  provider: p,
  demo,
  waitingSince,
  onChanged,
  onOpened,
}: {
  provider: ProviderState;
  demo: boolean;
  waitingSince?: number;
  onChanged: (p: ProviderState) => void;
  onOpened?: () => void;
}) {
  const [keyOpen, setKeyOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const credits = creditsLine(p);
  const broken = p.connected && p.status === "error";
  const notSimulated = demo && !p.signIn && !["apollo", "hunter"].includes(p.id);

  async function disconnect() {
    setBusy(true);
    setError(null);
    try {
      await del(`/api/providers/${p.id}`);
      onChanged(disconnected(p));
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  }

  let action: React.ReactNode;
  if (p.connected && !broken) {
    action = (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Mark tone="ok">Connected</Mark>
        <Button small kind="quiet" busy={busy} onClick={disconnect}>
          Disconnect
        </Button>
      </div>
    );
  } else if (notSimulated) {
    action = <span className="text-[0.92rem] text-ink-soft">Not in demo mode</span>;
  } else if (p.signIn) {
    action = (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <SignInLink provider={p} again={broken} onOpened={onOpened} />
        {p.keyStep && !keyOpen ? (
          <button type="button" onClick={() => setKeyOpen(true)} className="text-[0.9rem] font-semibold text-link hover:underline">
            or use a key
          </button>
        ) : null}
      </div>
    );
  } else {
    action = keyOpen ? null : (
      <Button onClick={() => setKeyOpen(true)}>{broken ? "Replace key" : "Add key"}</Button>
    );
  }

  return (
    <li className="border-b border-rule px-3 py-3.5">
      <div className={`grid items-center gap-x-5 gap-y-1.5 ${COLUMNS}`}>
        <h3 className="text-[1.08rem]">{p.label}</h3>
        <p className="leading-snug">{p.finds ?? p.role}</p>
        <p className="leading-snug text-ink-soft">{p.freePlan ?? ""}</p>
        <div>{action}</div>
      </div>

      {waitingSince && !(p.connected && !broken) ? (
        <p className="mt-2 text-[0.95rem] text-ink-soft" role="status">
          Waiting for you to finish signing in to {p.label} in the other tab…
        </p>
      ) : null}
      {p.connected && (credits || p.plan) && !broken ? (
        <p className="mt-1.5 text-[0.92rem] text-ink-soft">{[planLabel(p.plan), credits].filter(Boolean).join(". ")}</p>
      ) : null}
      {broken && p.message ? (
        <div className="mt-2">
          <Notice tone="stop">{p.message}</Notice>
        </div>
      ) : null}
      {p.connected && !broken ? (
        <div className="mt-1.5">
          <BlockedList provider={p} />
        </div>
      ) : null}
      <ErrorNote error={error} />

      {keyOpen ? (
        <div className="mt-3 max-w-[40rem] border-l-2 border-yours-edge pl-4">
          <KeyForm
            provider={p}
            demo={demo}
            onSaved={(next, result) => {
              onChanged(next);
              if (result.ok || result.unreachable) setKeyOpen(false);
            }}
            onCancel={() => setKeyOpen(false)}
          />
        </div>
      ) : null}
    </li>
  );
}
