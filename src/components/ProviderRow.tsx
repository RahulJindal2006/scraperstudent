"use client";

import { useState } from "react";
import { del, formatWhen, postJson } from "@/lib/client";
import type { ProviderState } from "@/lib/providers/keys";
import type { Capability, ConnectionInfo } from "@/lib/providers/types";
import { KeyForm, SignInLink } from "./KeyForm";
import { Button, ErrorNote, Mark } from "./ui";

const CAPABILITY_LABELS: Record<Capability, string> = {
  people: "People search",
  email: "Email lookup",
  companies: "Company search",
  verify: "Email verification",
  inbox: "Shared inboxes",
};
const CAPABILITY_ORDER = Object.keys(CAPABILITY_LABELS) as Capability[];

/** "People search, email lookup and company search" */
function capabilityList(caps: Capability[]): string {
  const names = caps.map((c, i) => (i === 0 ? CAPABILITY_LABELS[c] : CAPABILITY_LABELS[c].toLowerCase()));
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : (names[0] ?? "");
}

export function creditsLine(p: ProviderState): string | null {
  const c = p.credits;
  if (!c) return null;
  const parts: string[] = [];
  if (typeof c.remaining === "number") parts.push(`${c.remaining.toLocaleString()} ${c.unit} left`);
  const d = c.detail ?? {};
  if (typeof d.searches_left === "number") parts.push(`${d.searches_left} searches left`);
  if (typeof d.verifications_left === "number") parts.push(`${d.verifications_left} verifications left`);
  if (typeof d.balance_usd === "number") parts.push(`balance $${d.balance_usd.toFixed(2)}`);
  if (typeof d.resets === "string" && d.resets) parts.push(`resets ${d.resets}`);
  if (typeof d.renews === "string" && d.renews) parts.push(`renews ${d.renews.slice(0, 10)}`);
  if (typeof d.cycle_ends === "string" && d.cycle_ends) parts.push(`cycle ends ${d.cycle_ends.slice(0, 10)}`);
  if (!parts.length && c.note) parts.push(c.note);
  return parts.join(", ") || null;
}

/** "Free plan", "Workspace: Acme". Providers report plan names in all sorts of casing. */
export function planLabel(plan: string | null): string | null {
  if (!plan) return null;
  if (/plan|workspace/i.test(plan)) return plan;
  const name = plan === plan.toUpperCase() ? plan.charAt(0) + plan.slice(1).toLowerCase() : plan;
  return `${name} plan`;
}

/** What a connection cannot do, grouped by reason so one refusal is explained once, not once per capability. */
export function blockedGroups(provider: ProviderState): Array<{ caps: Capability[]; reason: string }> {
  const blocked: Array<{ caps: Capability[]; reason: string }> = [];
  for (const cap of CAPABILITY_ORDER) {
    const status = provider.capabilityStatus?.[cap];
    if (!status || status.ok) continue;
    const reason = status.reason ?? "";
    const group = blocked.find((g) => g.reason === reason);
    if (group) group.caps.push(cap);
    else blocked.push({ caps: [cap], reason });
  }
  return blocked;
}

export function BlockedList({ provider }: { provider: ProviderState }) {
  const blocked = blockedGroups(provider);
  if (!blocked.length) return null;
  return (
    <ul className="space-y-1">
      {blocked.map((g) => (
        <li key={g.caps.join()} className="leading-snug">
          <Mark tone="warn">{capabilityList(g.caps)} unavailable</Mark>
          {/* The connection message often carries the same reason already. */}
          {g.reason && !provider.message?.includes(g.reason) ? <span className="text-ink-soft"> {g.reason}</span> : null}
        </li>
      ))}
    </ul>
  );
}

export const disconnected = (p: ProviderState): ProviderState => ({
  ...p,
  connected: false,
  authType: null,
  keyHint: null,
  status: "none",
  plan: null,
  message: null,
  credits: null,
  capabilityStatus: null,
  lastTestedAt: null,
});

/**
 * One data source in Settings: its connection status, and how to connect it.
 *
 * Sources with an official sign-in (Apollo, Hunter, Clay, Prospeo) are connected by signing
 * in on the provider's own site in a new tab. The rest take a key the provider issues for
 * outside apps. Either way the user's password is typed only on the provider's site.
 */
export function ProviderRow({ provider, demo, onChanged }: { provider: ProviderState; demo?: boolean; onChanged: (p: ProviderState) => void }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<"test" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(kind: "test" | "remove") {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "remove") {
        await del(`/api/providers/${provider.id}`);
        onChanged(disconnected(provider));
      } else {
        const out = await postJson<{ result: ConnectionInfo; provider: ProviderState }>(`/api/providers/${provider.id}/test`);
        onChanged(out.provider);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work.");
    } finally {
      setBusy(null);
    }
  }

  const credits = creditsLine(provider);
  const signedIn = provider.authType === "oauth";
  // Demo mode simulates Apollo, Hunter, Clay and Prospeo. Claude is never simulated: a real key works there in any mode.
  const simulated = Boolean(demo) && provider.id !== "anthropic";
  const unavailable = simulated && !provider.signIn && !["apollo", "hunter"].includes(provider.id);
  const showKeyForm = provider.keyStep && (editing || (!provider.connected && !provider.signIn));

  return (
    <li className="grid gap-x-8 gap-y-3 border-b border-rule py-5 md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
      <div>
        <h3 className="text-[1.08rem]">
          {provider.label}
          {provider.optional ? <span className="ml-2 font-normal text-ink-soft">optional</span> : null}
          {provider.experimental ? <span className="ml-2 font-normal text-warn">untested</span> : null}
        </h3>
        <p className="mt-1 leading-snug text-ink-soft">{provider.role}</p>
      </div>

      <div className="space-y-2.5">
        {provider.connected ? (
          <div className="space-y-1">
            <p className="flex flex-wrap items-baseline gap-x-3">
              {provider.status === "ok" ? <Mark tone="ok">Connected</Mark> : provider.status === "error" ? <Mark tone="stop">Not working</Mark> : <Mark tone="muted">Saved, not tested</Mark>}
              <span className="text-ink-soft">{signedIn ? "Signed in" : `key ${provider.keyHint}`}</span>
              {provider.plan ? <span>{planLabel(provider.plan)}</span> : null}
            </p>
            {credits ? <p>{credits}</p> : null}
            {provider.message ? <p className="leading-snug text-ink-soft">{provider.message}</p> : null}
            <BlockedList provider={provider} />
            {provider.lastTestedAt ? <p className="text-[0.9rem] text-ink-soft">Last tested {formatWhen(provider.lastTestedAt)}</p> : null}
          </div>
        ) : null}

        {unavailable && !provider.connected ? (
          <p className="leading-snug text-ink-soft">Not simulated in demo mode. Only Apollo, Hunter, Clay and Prospeo can be connected here.</p>
        ) : null}

        {!unavailable && showKeyForm ? (
          <KeyForm
            provider={provider}
            demo={demo}
            onSaved={(p, result) => {
              onChanged(p);
              // A key the provider rejected leaves the form open, so another one can be pasted straight away.
              setEditing(!result.ok && !result.unreachable);
            }}
            onCancel={provider.connected || provider.signIn ? () => setEditing(false) : undefined}
          />
        ) : null}

        <ErrorNote error={error} />

        {unavailable && !provider.connected ? null : (
          <div className="flex flex-wrap items-center gap-2">
            {provider.signIn && !editing ? <SignInLink provider={provider} again={provider.connected} small /> : null}
            {provider.connected && !editing ? (
              <>
                <Button small busy={busy === "test"} onClick={() => run("test")}>
                  Test connection
                </Button>
                {provider.keyStep ? (
                  <Button small onClick={() => setEditing(true)}>
                    {signedIn ? "Use a key instead" : "Replace key"}
                  </Button>
                ) : null}
                <Button small kind="danger" busy={busy === "remove"} onClick={() => run("remove")}>
                  {signedIn ? "Disconnect" : "Remove"}
                </Button>
              </>
            ) : null}
            {!provider.connected && provider.signIn && provider.keyStep && !editing ? (
              <Button small kind="quiet" onClick={() => setEditing(true)}>
                Use a key instead
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </li>
  );
}
