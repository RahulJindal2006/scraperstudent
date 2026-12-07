"use client";

import Link from "next/link";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { ApiError, getJson } from "@/lib/client";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import { cx, Notice } from "./ui";

export type Me = {
  user: { email: string | null };
  authMode: "supabase" | "dev" | "none";
  demoMode: boolean;
  runMode: "inngest" | "inline";
  hasAi: boolean;
  hasPublicUrl: boolean;
  h1b: { loaded: boolean; files: Array<{ source: string; fiscal_year: number; employers: number }> };
  /** Setup steps this deployment is still missing. */
  setup: string[];
};

const MeContext = createContext<Me | null>(null);
export const useMe = () => useContext(MeContext);

export type SectionId = "search" | "history" | "contacted" | "settings";

const NAV: Array<{ id: SectionId; href: string; label: string }> = [
  { id: "search", href: "/", label: "New search" },
  { id: "history", href: "/history", label: "History" },
  { id: "contacted", href: "/contacted", label: "Already contacted" },
  { id: "settings", href: "/settings", label: "Settings" },
];

export function AppShell({ children, wide, section }: { children: ReactNode; wide?: boolean; section: SectionId }) {
  const [me, setMe] = useState<Me | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    getJson<Me>("/api/me")
      .then(setMe)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) return; // being redirected to /login
        setProblem(e instanceof Error ? e.message : "Could not load your account.");
      });
  }, []);

  async function signOut() {
    await createSupabaseBrowserClient()?.auth.signOut();
    // A full page load, on purpose: every piece of signed-in state is dropped.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.href = "/login";
  }

  return (
    <MeContext.Provider value={me}>
      <header className="border-b border-ink bg-white">
        <div className="mx-auto flex max-w-[84rem] flex-wrap items-center gap-x-8 gap-y-2 px-5 py-3">
          <Link href="/" className="text-[1.25rem] font-extrabold tracking-tight text-ink hover:no-underline">
            ScraperStudent
          </Link>
          <nav aria-label="Main" className="flex flex-wrap gap-x-1">
            {NAV.map((n) => (
              <Link
                key={n.href}
                href={n.href}
                aria-current={n.id === section ? "page" : undefined}
                className={cx("rounded-[3px] px-2.5 py-1 font-semibold hover:no-underline", n.id === section ? "bg-ink text-white" : "text-ink hover:bg-wash")}
              >
                {n.label}
              </Link>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3 text-ink-soft">
            {me?.user.email ? <span>{me.user.email}</span> : null}
            {me?.authMode === "supabase" ? (
              <button type="button" onClick={signOut} className="font-semibold text-link hover:underline">
                Sign out
              </button>
            ) : null}
          </div>
        </div>
      </header>

      {me?.demoMode ? (
        <div className="border-b border-warn bg-warn-wash">
          <p className="mx-auto max-w-[84rem] px-5 py-2">
            <strong>Demo mode.</strong> Apollo, Hunter, Clay and Prospeo are simulated here, and every company and person is invented. Signing in to them opens a pretend sign-in page. To use your real accounts, remove <code>DEMO_MODE</code> from the deployment&rsquo;s settings and redeploy.
          </p>
        </div>
      ) : null}
      {me?.setup.length ? (
        <div className="border-b border-warn bg-warn-wash">
          <div className="mx-auto max-w-[84rem] px-5 py-2">
            <strong>Setup is not finished.</strong>
            {me.setup.length === 1 ? (
              <> {me.setup[0]}</>
            ) : (
              <ul className="mt-1 list-disc pl-5">
                {me.setup.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
      {me?.authMode === "dev" && !me.demoMode ? (
        <div className="border-b border-rule bg-wash">
          <p className="mx-auto max-w-[84rem] px-5 py-2">Local single-user mode: there is no login. Do not put this copy on the public internet.</p>
        </div>
      ) : null}

      <main className={cx("mx-auto px-5 pb-20 pt-7", wide ? "max-w-[84rem]" : "max-w-[62rem]")}>
        {problem ? (
          <Notice tone="stop" title="The app is not set up yet">
            {problem}
          </Notice>
        ) : (
          children
        )}
      </main>
    </MeContext.Provider>
  );
}
