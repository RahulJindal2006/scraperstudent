"use client";

import { useEffect, useRef } from "react";
import { CONNECT_CHANNEL } from "@/lib/providers/names";

/**
 * Reload the account list when a sign-in finishes in another tab: straight away when that
 * tab says so, and whenever this tab gets the focus back (for browsers without
 * BroadcastChannel, or a tab that was closed early).
 */
export function useConnectRefresh(refresh: () => void): void {
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  }, [refresh]);

  useEffect(() => {
    const run = () => latest.current();
    const onVisible = () => {
      if (document.visibilityState === "visible") run();
    };
    window.addEventListener("focus", run);
    document.addEventListener("visibilitychange", onVisible);
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel(CONNECT_CHANNEL);
      channel.onmessage = run;
    } catch {
      channel = null;
    }
    return () => {
      window.removeEventListener("focus", run);
      document.removeEventListener("visibilitychange", onVisible);
      channel?.close();
    };
  }, []);
}
