"use client";

import { useCallback, useEffect, useState } from "react";
import { getJson, putJson } from "@/lib/client";
import type { SourceId } from "@/lib/plan/schema";
import type { ProviderState, UserSettings } from "@/lib/providers/keys";
import { useMe } from "./AppShell";
import { ProviderRow } from "./ProviderRow";
import { useConnectRefresh } from "./useConnectRefresh";
import { Button, Check, ErrorNote, Loading, Mark, Notice, Section } from "./ui";

export function Settings() {
  const me = useMe();
  const [providers, setProviders] = useState<ProviderState[] | null>(null);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    getJson<{ providers: ProviderState[]; settings: UserSettings }>("/api/providers")
      .then((d) => {
        setProviders(d.providers);
        setSettings(d.settings);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Could not load settings."));
  }, []);
  useEffect(load, [load]);
  useConnectRefresh(load);

  async function save(patch: Partial<UserSettings>) {
    if (!settings) return;
    setSettings({ ...settings, ...patch });
    try {
      setSettings(await putJson<UserSettings>("/api/settings", patch));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save.");
    }
  }

  function move(id: SourceId, by: -1 | 1) {
    if (!settings) return;
    const order = [...settings.sourceOrder];
    const i = order.indexOf(id);
    const j = i + by;
    if (i < 0 || j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    void save({ sourceOrder: order });
  }

  if (!providers || !settings) return error ? <ErrorNote error={error} /> : <Loading what="Loading settings" />;

  const sources = providers.filter((p) => p.id !== "anthropic");
  const claude = providers.find((p) => p.id === "anthropic");
  const byId = new Map(sources.map((p) => [p.id, p]));
  const update = (p: ProviderState) => setProviders((list) => (list ?? []).map((x) => (x.id === p.id ? p : x)));
  const demo = me?.demoMode ?? false;

  return (
    <div className="space-y-9">
      <div>
        <h1 className="text-[1.9rem]">Settings</h1>
        <p className="mt-2 max-w-[46rem] text-ink-soft">
          ScraperStudent uses your own accounts with each data source and never resells data: every lookup is paid for with your credits, through that source&apos;s official connection for apps. Apollo, Hunter, Clay and Prospeo connect by signing in on their own site; the others give you a key to paste. Sign-ins and keys are stored encrypted and are only ever used on the server.
        </p>
      </div>
      <ErrorNote error={error} />

      <Section title="Your accounts">
        <ul className="border-t border-rule">
          {sources.map((p) => (
            <ProviderRow key={p.id} provider={p} demo={demo} onChanged={update} />
          ))}
        </ul>
        <p className="mt-3 max-w-[46rem] leading-snug text-ink-soft">
          Outreach.io is not a data source; exporting to it is planned for later.
        </p>
      </Section>

      <Section title="Order to try sources in" aside="Applies to new searches. You can change it per search in the plan.">
        <p className="mb-3 max-w-[46rem] leading-snug text-ink-soft">
          Sources are tried from top to bottom, for finding people and for getting emails, and the first email found is kept. Put the cheapest source you trust first. Sources that are not connected are skipped.
        </p>
        <ol className="max-w-[34rem] border-t border-rule">
          {settings.sourceOrder.map((id, i) => {
            const p = byId.get(id);
            if (!p) return null;
            return (
              <li key={id} className="flex items-center gap-3 border-b border-rule py-2">
                <span className="w-5 text-right text-ink-soft">{i + 1}</span>
                <span className="flex-1 font-semibold">
                  {p.label}
                  {!p.connected ? <span className="ml-2 font-normal text-ink-soft">not connected</span> : null}
                </span>
                <Button small disabled={i === 0} onClick={() => move(id, -1)} aria-label={`Move ${p.label} up`}>
                  Up
                </Button>
                <Button small disabled={i === settings.sourceOrder.length - 1} onClick={() => move(id, 1)} aria-label={`Move ${p.label} down`}>
                  Down
                </Button>
              </li>
            );
          })}
        </ol>
        <div className="mt-4">
          <Check
            label="Verify found emails with the verification service (Hunter)"
            hint="Half a Hunter credit per address. Without it, emails are labelled from each source's own status only."
            checked={settings.verifyEmails}
            onChange={(v) => save({ verifyEmails: v })}
          />
        </div>
      </Section>

      <Section title="Reading your requests">
        <ul className="border-t border-rule">{claude ? <ProviderRow provider={claude} demo={demo} onChanged={update} /> : null}</ul>
      </Section>

      <Section title="US visa sponsorship data">
        {me?.h1b.loaded ? (
          <div className="max-w-[46rem] space-y-2">
            <p>
              <Mark tone="ok">Loaded</Mark>
            </p>
            <ul className="list-disc pl-5">
              {me.h1b.files.map((f) => (
                <li key={`${f.source}-${f.fiscal_year}`}>
                  {f.source === "USCIS" ? "USCIS H-1B Employer Data Hub" : f.source === "DOL LCA" ? "DOL LCA disclosure data" : "Demo sample data"}, fiscal year {f.fiscal_year}: {f.employers.toLocaleString()} employers
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <Notice tone="warn" title="Not loaded yet">
            Until the public USCIS and Department of Labor files are imported, every US employer is labelled &quot;Verify&quot; and searches that require sponsorship cannot filter. Whoever runs this copy can load them with <code>npm run h1b:import</code>; the README has the two download links.
          </Notice>
        )}
      </Section>

      <Section title="This copy of ScraperStudent">
        <ul className="max-w-[46rem] list-disc space-y-1 pl-5 leading-snug">
          <li>Background jobs: {me?.runMode === "inngest" ? "Inngest" : "inside the web server (fine on your own machine; use Inngest when deployed)"}.</li>
          <li>
            Public address for provider callbacks: {me?.hasPublicUrl ? "set" : "not set, so SignalHire email lookups are skipped (set APP_URL)"}.
          </li>
          <li>Sign-in: {me?.authMode === "supabase" ? "Supabase accounts" : "local single-user mode"}.</li>
        </ul>
      </Section>
    </div>
  );
}
