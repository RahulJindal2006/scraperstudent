"use client";

import Link from "next/link";
import { useState, useSyncExternalStore } from "react";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import { Button, Notice, TextField } from "./ui";

/** Set after the first sign-in or sign-up on this browser, so returning visitors see "Sign in" first. */
const RETURNING = "scraperstudent.returning";

function markReturning() {
  try {
    window.localStorage.setItem(RETURNING, "1");
  } catch {
    /* storage unavailable: the form simply opens on "Create account" next time */
  }
}

function isReturning(): boolean {
  try {
    return window.localStorage.getItem(RETURNING) === "1";
  } catch {
    return false;
  }
}
const noSubscribe = () => () => {};

export function LoginForm() {
  // New visitors start on "Create account"; someone who has signed in on this browser before starts on "Sign in".
  const returning = useSyncExternalStore(noSubscribe, isReturning, () => false);
  const [chosen, setMode] = useState<"in" | "up" | null>(null);
  const mode = chosen ?? (returning ? "in" : "up");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const supabase = createSupabaseBrowserClient();

  if (!supabase) {
    return (
      <Notice tone="warn" title="Login is not configured on this copy">
        Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, or run locally with AUTH_MODE=dev. See the README. If you are running in local mode, <Link href="/">go to the app</Link>.
      </Notice>
    );
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      if (mode === "in") {
        const { error: err } = await supabase!.auth.signInWithPassword({ email, password });
        if (err) throw err;
        markReturning();
        // A full page load, on purpose: the server must see the new session cookie.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.href = "/";
        return;
      }
      const { data, error: err } = await supabase!.auth.signUp({ email, password, options: { emailRedirectTo: `${window.location.origin}/auth/confirm` } });
      if (err) throw err;
      markReturning();
      if (data.session) {
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.href = "/";
        return;
      }
      setInfo("Account created. Check your inbox for a confirmation link, then sign in.");
      setMode("in");
    } catch (err) {
      setError(err instanceof Error ? err.message : "That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <div>
        <h1 className="text-[1.9rem] leading-tight">{mode === "up" ? "Create your account" : "Sign in"}</h1>
        <p className="mt-2 text-ink-soft">
          {mode === "up"
            ? "Next you connect the sites ScraperStudent searches, like Clay, Hunter and Apollo. Your searches and lists are private to your account."
            : "Your searches, your Already Contacted list and your connected sites are private to your account."}
        </p>
      </div>
      <TextField label="Email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
      <TextField
        label="Password"
        hint={mode === "up" ? "At least 8 characters" : undefined}
        type="password"
        autoComplete={mode === "in" ? "current-password" : "new-password"}
        required
        minLength={mode === "up" ? 8 : undefined}
        value={password}
        onChange={(e) => setPassword(e.target.value)}
      />
      {error ? <Notice tone="stop">{error}</Notice> : null}
      {info ? <Notice tone="ok">{info}</Notice> : null}
      <div className="flex flex-wrap items-center gap-4">
        <Button kind="primary" type="submit" busy={busy}>
          {mode === "in" ? "Sign in" : "Create account"}
        </Button>
        <button type="button" className="font-semibold text-link hover:underline" onClick={() => setMode(mode === "in" ? "up" : "in")}>
          {mode === "in" ? "Create an account instead" : "I already have an account"}
        </button>
      </div>
    </form>
  );
}
