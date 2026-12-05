"use client";

import { useState } from "react";

import { authClient } from "@/lib/auth-client";

import { ERROR, PRIMARY } from "./styles";

/// The Link GitHub button: GitHub's sign-in, linking that account to the one
/// signed in here rather than signing in as someone else.
export function LinkGitHub({ available }: { available: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(available ? null : "GitHub sign-in isn't set up here yet");
  const link = async () => {
    setBusy(true);
    setError(null);
    const { error } = await authClient.linkSocial({ provider: "github", callbackURL: "/app/link-github" });
    // On success the browser is already leaving for GitHub.
    if (error) {
      setError(error.message ?? "Couldn't start linking GitHub");
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col items-start gap-3">
      <button type="button" className={PRIMARY} disabled={busy || !available} onClick={link}>
        Link GitHub
      </button>
      {error && <p className={ERROR}>{error}</p>}
    </div>
  );
}
