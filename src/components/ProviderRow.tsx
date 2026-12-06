"use client";

import { useState, type ReactNode } from "react";
import { del, formatWhen, postJson, putJson } from "@/lib/client";
import type { ProviderState } from "@/lib/providers/keys";
import type { Capability, ConnectionInfo } from "@/lib/providers/types";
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

/** The pretend accounts the local stand-in accepts in demo mode. */
const DEMO_KEYS: Record<string, string> = { apollo: "demo-apollo", hunter: "demo-hunter" };

function creditsLine(p: ProviderState): string | null {
  const c = p.credits;
  if (!c) return null;
  const parts: string[] = [];
  if (typeof c.remaining === "number") parts.push(`${c.remaining.toLocaleString()} ${c.unit} left`);
  const d = c.detail ?? {};
  if (typeof d.searches_left === "number") parts.push(`${d.searches_left} searches left`);
  if (typeof d.verifications_left === "number") parts.push(`${d.verifications_left} verifications left`);
  if (typeof d.balance_usd === "number") parts.push(`balance $${d.balance_usd.toFixed(2)}`);
  if (typeof d.resets === "string" && d.resets) parts.push(`resets ${d.resets}`);
  if (typeof d.cycle_ends === "string" && d.cycle_ends) parts.push(`cycle ends ${d.cycle_ends.slice(0, 10)}`);
  if (!parts.length && c.note) parts.push(c.note);
  return parts.join(", ") || null;
}

/**
 * One data source: its connection status, and the steps to connect it.
 *
 * The user signs in on the provider's own site, in their own browser tab, and brings back
 * the key that site issues for outside apps. This app never signs in to a provider's
 * website and never reads its pages.
 */
export function ProviderRow({ provider, demo, onChanged }: { provider: ProviderState; demo?: boolean; onChanged: (p: ProviderState) => void }) {
  const [key, setKey] = useState("");
  const [editing, setEditing] = useState(!provider.connected);
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(kind: "save" | "test" | "remove") {
    setBusy(kind);
    setError(null);
    try {
      if (kind === "remove") {
        await del(`/api/providers/${provider.id}`);
        onChanged({ ...provider, connected: false, keyHint: null, status: "none", plan: null, message: null, credits: null, capabilityStatus: null, lastTestedAt: null });
        setEditing(true);
      } else {
        const out =
          kind === "save"
            ? await putJson<{ result: ConnectionInfo; provider: ProviderState }>(`/api/providers/${provider.id}`, { apiKey: key })
            : await postJson<{ result: ConnectionInfo; provider: ProviderState }>(`/api/providers/${provider.id}/test`);
        onChanged(out.provider);
        setKey("");
        // A key the provider rejected leaves the steps open, so another one can be pasted straight
        // away. When the provider could not be reached the key may be fine: show "Test connection".
        setEditing(kind === "save" && !out.result.ok && !out.result.unreachable);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work.");
    } finally {
      setBusy(null);
    }
  }

  // What this key cannot do, grouped by reason so one refusal is explained once, not once per capability.
  const blocked: Array<{ caps: Capability[]; reason: string }> = [];
  for (const cap of CAPABILITY_ORDER) {
    const status = provider.capabilityStatus?.[cap];
    if (!status || status.ok) continue;
    const reason = status.reason ?? "";
    const group = blocked.find((g) => g.reason === reason);
    if (group) group.caps.push(cap);
    else blocked.push({ caps: [cap], reason });
  }
  const credits = creditsLine(provider);
  const fieldId = `key-${provider.id}`;
  const keyWord = provider.keyLabel === "API key" ? "key" : provider.keyLabel;

  // In demo mode only Apollo and Hunter have a stand-in, so the other data sources cannot be
  // connected. Claude is never simulated: a real key works there in any mode.
  const simulated = Boolean(demo) && provider.id !== "anthropic";
  const demoKey = simulated ? DEMO_KEYS[provider.id] : undefined;
  const unavailable = simulated && !demoKey;

  const field = (
    <div className="min-w-0 flex-1">
      <label htmlFor={fieldId} className="mb-1 block font-semibold">
        {provider.connected ? `Paste the new ${keyWord} here` : `Paste the ${keyWord} here`}
      </label>
      <input id={fieldId} type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} className="field" />
    </div>
  );

  const steps: ReactNode[] = [];
  if (demoKey) {
    steps.push(
      <p className="leading-snug">
        Demo mode: there is no real {provider.label} account to sign in to.{" "}
        <button type="button" onClick={() => setKey(demoKey)} className="font-semibold text-link hover:underline">
          Use the demo key
        </button>
      </p>,
    );
  } else {
    if (provider.connectUrl) {
      steps.push(
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <a
            href={provider.connectUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex rounded-[3px] border border-ink bg-white px-3 py-1.5 font-semibold leading-tight text-ink hover:bg-wash hover:no-underline"
          >
            Open {provider.connectName ?? provider.label} and sign in
          </a>
          <span className="text-[0.9rem] text-ink-soft">Opens in a new tab.</span>
        </p>,
      );
    }
    steps.push(
      <p className="leading-snug">
        {provider.keyHelp}{" "}
        <a href={provider.docsUrl} target="_blank" rel="noreferrer" className="whitespace-nowrap text-[0.9rem]">
          API documentation
        </a>
      </p>,
    );
  }
  steps.push(field);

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
              <span className="text-ink-soft">key {provider.keyHint}</span>
              {provider.plan ? <span>{provider.plan} plan</span> : null}
            </p>
            {credits ? <p>{credits}</p> : null}
            {provider.message ? <p className="leading-snug text-ink-soft">{provider.message}</p> : null}
            {blocked.length ? (
              <ul className="space-y-1">
                {blocked.map((g) => (
                  <li key={g.caps.join()} className="leading-snug">
                    <Mark tone="warn">{capabilityList(g.caps)} unavailable</Mark>
                    {/* The connection message often carries the same reason already. */}
                    {g.reason && !provider.message?.includes(g.reason) ? <span className="text-ink-soft"> {g.reason}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {provider.lastTestedAt ? <p className="text-[0.9rem] text-ink-soft">Last tested {formatWhen(provider.lastTestedAt)}</p> : null}
          </div>
        ) : null}

        {unavailable && !provider.connected ? (
          <p className="leading-snug text-ink-soft">Not simulated in demo mode. Only Apollo and Hunter can be connected here.</p>
        ) : editing ? (
          <ol className="space-y-3">
            {steps.map((step, i) => (
              <li key={i} className="flex gap-3">
                <span aria-hidden className="w-3 shrink-0 pt-px font-bold tabular-nums">
                  {i + 1}
                </span>
                <div className="min-w-0 flex-1">{step}</div>
              </li>
            ))}
          </ol>
        ) : null}

        <ErrorNote error={error} />

        {unavailable && !provider.connected ? null : (
          <div className="flex flex-wrap gap-2">
            {editing ? (
              <>
                <Button kind="primary" small busy={busy === "save"} disabled={key.trim().length < 6} onClick={() => run("save")}>
                  {provider.connected ? "Save and test" : `Connect ${provider.label}`}
                </Button>
                {provider.connected ? (
                  <Button small onClick={() => setEditing(false)}>
                    Cancel
                  </Button>
                ) : null}
              </>
            ) : (
              <>
                <Button small busy={busy === "test"} onClick={() => run("test")}>
                  Test connection
                </Button>
                <Button small onClick={() => setEditing(true)}>
                  Replace key
                </Button>
                <Button small kind="danger" busy={busy === "remove"} onClick={() => run("remove")}>
                  Remove
                </Button>
              </>
            )}
          </div>
        )}
      </div>
    </li>
  );
}
