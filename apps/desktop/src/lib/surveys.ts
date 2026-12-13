// PostHog in the webview, and it is here for **surveys alone**.
//
// Every event this app reports is still sent by `analytics.rs` over one POST,
// and the SDK is told to capture nothing of its own: no autocapture, no
// pageviews, no session recording. What it does that Rust cannot is draw a
// survey — PostHog's surveys are a `posthog-js` feature, fetched and rendered
// client-side, so without an SDK in the window there is nothing in this app a
// survey could appear in. That, and `$set`ting person properties, which is what
// makes a survey *targetable*: `source: "app"` rides every event as an event
// property today, and survey targeting reads persons.
//
// **The marketing site can never draw one**, whatever a survey is targeted at:
// it loads `posthog-js/dist/module.slim`, which drops surveys outright.
//
// **Whether to start is Rust's answer.** `analytics_identity` answers with a
// key, a host, an id and the properties together, or with nothing — no key
// compiled in, or `WAIN_NO_ANALYTICS` — and nothing is the refusal.
import { invoke } from "@/lib/transport";

import type { SurveyIdentity } from "@/types/events";

/// The SDK once started, so the usage switch can stop it mid-run.
let started: {
  set_config(c: { disable_surveys: boolean }): void;
  opt_out_capturing(): void;
  opt_in_capturing(o: { captureEventName: false }): void;
} | null = null;

/// Starts PostHog, or does nothing where Rust refuses. Called at startup, and
/// again when the usage switch comes back on in a run that never started it.
export async function startSurveys(): Promise<void> {
  try {
    const identity = await invoke<SurveyIdentity | null>("analytics_identity");
    // Loaded only on a yes: it is ~300KB, parsed otherwise on every launch of a
    // build that sends nothing.
    if (!identity) return;
    // The survey renderer rides along: the SDK would fetch it as a remote
    // <script>, which the CSP refuses.
    const [{ default: posthog }] = await Promise.all([import("posthog-js"), import("posthog-js/dist/surveys")]);

    posthog.init(identity.key, {
      api_host: identity.host,
      // The id Rust posts under, so the SDK joins that person rather than
      // minting a second one beside it. `bootstrap` and not `identify`: the
      // POSTs have already made this a person, and identifying into it would
      // alias an anonymous id nobody ever used.
      bootstrap: { distinctID: identity.distinctId },
      // Surveys target persons, so there has to be one. The app's id is stable
      // and already a person in practice; `identified_only` — the site's
      // setting, where a visitor is an anonymous cookie id — would leave
      // nothing here to target.
      person_profiles: "always",
      // Rust owns events. Everything the SDK would capture on its own is off,
      // including pageviews, which in a single-window desktop app measure the
      // window opening and nothing else.
      autocapture: false,
      capture_pageview: false,
      capture_pageleave: false,
      disable_session_recording: true,
      disable_external_dependency_loading: true,
      loaded: (ph) => {
        // Rust has said yes, so an opt-out the SDK saved in an earlier run, when
        // the switch was off, is stale. Without this it drops every capture.
        // Called on `posthog`, the same instance: `ph`'s narrower type takes no options.
        if (posthog.has_opted_out_capturing()) posthog.opt_in_capturing({ captureEventName: false });
        ph.setPersonProperties(identity.personProperties);
      },
    });
    started = posthog;
  } catch (e) {
    // Best effort, like every other analytics path: the one thing worse than a
    // survey never appearing is the app failing because one could not.
    console.error("[surveys]", e);
  }
}

/// Follows Settings → Privacy's usage switch. Off stops surveys and anything
/// the SDK would send; on again starts it in a run that never had it, and
/// otherwise opts the SDK back in, with surveys back from the next launch,
/// since re-initialising a live SDK is not supported.
export async function setSurveysAllowed(on: boolean): Promise<void> {
  if (on) {
    if (!started) return startSurveys();
    // The SDK saves the opt-out below, so it must be undone here.
    started.opt_in_capturing({ captureEventName: false });
    return;
  }
  started?.set_config({ disable_surveys: true });
  started?.opt_out_capturing();
}
