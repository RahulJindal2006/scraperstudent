"use client";

import Link from "next/link";
import { useState } from "react";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import { Button, Notice, TextField } from "./ui";

export function LoginForm() {
  const [mode, setMode] = useState<"in" | "up">("in");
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
        // A full page load, on purpose: the server must see the new session cookie.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination
        window.location.href = "/";
        return;
      }
      const { data, error: err } = await supabase!.auth.signUp({ email, password, options: { emailRedirectTo: `${window.location.origin}/auth/confirm` } });
      if (err) throw err;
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
