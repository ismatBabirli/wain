import { describe, expect, test } from "vitest";

import { cloudListed, type CloudOrgs } from "./cloudGithub";
import { listedSettingsTabs, SETTINGS_TABS, shownSettingsTab } from "./settingsTabs";

const answer = (extra: Partial<CloudOrgs>): CloudOrgs => ({
  signedIn: true,
  open: true,
  orgs: [],
  siteUrl: "https://www.wainhq.com",
  createOrgUrl: "https://www.wainhq.com/app/new",
  linkGithubUrl: "https://www.wainhq.com/app/link-github",
  ...extra,
});

describe("Settings lists Cloud only for an account Cloud is open to", () => {
  test("an open account sees the tab, and a route to it lands there", () => {
    const tabs = listedSettingsTabs(cloudListed(answer({})));
    expect(tabs).toEqual(SETTINGS_TABS);
    expect(tabs).toContain("cloud");
    expect(shownSettingsTab("cloud", tabs)).toBe("cloud");
    // A server from before the gate sends no `open` and kept the tab.
    expect(cloudListed(answer({ open: undefined }))).toBe(true);
  });

  test("a closed, signed-out or unanswered account has no tab, and a route to it falls to the first", () => {
    for (const orgs of [answer({ open: false }), answer({ signedIn: false }), null]) {
      const tabs = listedSettingsTabs(cloudListed(orgs));
      expect(tabs).not.toContain("cloud");
      expect(tabs).toEqual(SETTINGS_TABS.filter((t) => t !== "cloud"));
      expect(shownSettingsTab("cloud", tabs)).toBe(SETTINGS_TABS[0]);
      expect(shownSettingsTab("privacy", tabs)).toBe("privacy");
    }
  });
});
