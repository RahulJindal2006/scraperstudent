"use client";

import { useState, type ReactNode } from "react";
import { putJson } from "@/lib/client";
import type { ProviderState } from "@/lib/providers/keys";
import type { ConnectionInfo } from "@/lib/providers/types";
import { Button, ErrorNote } from "./ui";

/** The pretend accounts the local stand-ins accept in demo mode. */
export const DEMO_KEYS: Record<string, string> = { apollo: "demo-apollo", hunter: "demo-hunter", prospeo: "demo-prospeo" };

/**
 * Connect an account with a key: open the provider's site, copy the key it issues, paste it.
 * Saving tests the key straight away.
 */
export function KeyForm({
  provider,
  demo,
  onSaved,
  onCancel,
}: {
  provider: ProviderState;
  demo?: boolean;
  onSaved: (p: ProviderState, result: ConnectionInfo) => void;
  onCancel?: () => void;
}) {
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fieldId = `key-${provider.id}`;
  const keyWord = provider.keyLabel === "API key" ? "key" : provider.keyLabel;
  const demoKey = demo && provider.id !== "anthropic" ? DEMO_KEYS[provider.id] : undefined;

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const out = await putJson<{ result: ConnectionInfo; provider: ProviderState }>(`/api/providers/${provider.id}`, { apiKey: key });
      setKey("");
      onSaved(out.provider, out.result);
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work.");
    } finally {
      setBusy(false);
    }
  }

  const steps: ReactNode[] = [];
  if (demoKey) {
    steps.push(
      <p className="leading-snug">
        Demo mode: there is no real {provider.label} account here.{" "}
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
  steps.push(
    <div className="min-w-0 flex-1">
      <label htmlFor={fieldId} className="mb-1 block font-semibold">
        {provider.connected && provider.authType === "key" ? `Paste the new ${keyWord} here` : `Paste the ${keyWord} here`}
      </label>
      <input id={fieldId} type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} className="field" />
    </div>,
  );

  return (
    <div className="space-y-3">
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
      <ErrorNote error={error} />
      <div className="flex flex-wrap gap-2">
        <Button kind="primary" small busy={busy} disabled={key.trim().length < 6} onClick={save}>
          {provider.connected ? "Save and test" : `Connect ${provider.label}`}
        </Button>
        {onCancel ? (
          <Button small onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** A link styled as the main button, that opens the provider's sign-in in a new tab. */
export function SignInLink({ provider, again, onOpened, small }: { provider: ProviderState; again?: boolean; onOpened?: () => void; small?: boolean }) {
  return (
    <a
      href={`/api/connect/${provider.id}/start`}
      target="_blank"
      rel="noopener"
      onClick={onOpened}
      className={`inline-flex items-center justify-center whitespace-nowrap rounded-[3px] border border-ink bg-ink font-semibold leading-tight text-white hover:bg-head hover:no-underline ${small ? "px-2.5 py-1 text-[0.87rem]" : "px-3.5 py-2"}`}
    >
      {again ? "Sign in again" : `Sign in`}
      <span className="sr-only"> to {provider.label} (opens a new tab)</span>
    </a>
  );
}
