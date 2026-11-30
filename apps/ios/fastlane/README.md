# App Store listing

`metadata/` is the listing for "Wain: AI Bots & Coding Agents" (Apple ID 6839484995), in the layout `fastlane deliver` reads. `fastlane listing`, run from `apps/ios`, uploads it with the screenshots and `age_rating.json`, using the "Wain CI" API key from infra (Touch ID):

```bash
~/projects/infra/scripts/secret.sh run -f ~/projects/infra/services/wain/.env -- fastlane listing
```

It never uploads a build or submits; picking the build and Add for Review stay by hand. It sets the App Store version to the build's `MARKETING_VERSION`, since a build can only go on a version of its own number.

Limits: name and subtitle 30 characters, promotional text 170, keywords 100, description 4000. Keywords skip the words already in the name, and name no other app or trademark. Other agents are named only in the description, as what Wain works with.

`review_information/notes.txt` holds `DEMO_CONNECT_LINE`, which the lane fills from `WAIN_REVIEW_CONNECT_LINE` in infra's env: the line carries the demo machine's token, so it never goes in this public repo. Without it the notes say TODO. The review contact is set in App Store Connect and the lane leaves it alone.

## The App Review demo machine

Reviewers pair with `wain@162.35.112.152`, a box that runs nothing else: `wain-serve` as the unprivileged `wain` user, its home in `~/demo/home` (a systemd drop-in sets `WAIN_HOME`), reached only through its tunnel, analytics off. Claude Code there signs in with a capped Anthropic API key in `~/.config/wain-demo/agent.env`, which agents on the box can read, so it must never be a personal login.

The demo is the store seed: two bots, three projects, routines, and live question and permission cards. A card is gone once answered or after a restart, so run the reset before each submission:

```bash
ssh wain@162.35.112.152 demo-seed/reset.sh
```

`scripts/review_demo_reset.sh` is that script (copy it to `~/demo-seed/reset.sh` beside `store_seed.py`). It keeps the box's own token, its tunnel and `settings.json`, so the connect line in the review notes and Play's sign-in details stays valid. To change the token, delete `~/.config/wain-demo/keep/serve-token` and `~/demo/home/serve-token`, reset, then update `WAIN_REVIEW_CONNECT_LINE`, rerun the lane and paste the line into Play. The line goes into infra's env single-quoted, since its loader reads the file as shell.

## Answers that live only in App Store Connect

- **App Privacy: Data Not Linked to You**, and no tracking. Collected, for Analytics: Usage Data → Product Interaction (that the app opened, the days it is used), Diagnostics → Crash Data (the crash type and offsets into Wain's own code, never a message), and Identifiers → Device ID (a random id made on the phone). Usage data and crash reports are each on by default, and each can be turned off in Settings → Privacy; with both off the id is deleted. They go to PostHog in the US with the app's version and build and the iOS version, tied to no account, name or email, and PostHog drops the IP address. No account. The push token goes to wainhq.com once, which seals it into a handle and keeps nothing; the handle lives on the user's own machines. Alert text passes straight through to Apple. Dictation runs on the phone or on the user's own Mac. The one judgment call: the relay keeps a per-phone alert count under a one-way hash of the token for about a day, to rate-limit.
- **Age rating: 4+.** Every content question is None; `age_rating.json` holds the answers fastlane knows, and Shared Location and Dating, which it doesn't yet, are No in App Store Connect. No user-to-user messaging, no web browsing, no ads. The app shows text the user's own coding agents write.
- **Category:** Productivity, then Developer Tools (`metadata/primary_category.txt`, `secondary_category.txt`). Wain is sold as bots for anyone first and coding agents second.
- **Price:** free, every country but China mainland, which asks new apps for a Security Assessment and an AIGC filing first.
- **Export compliance:** HTTPS and standard crypto only, already declared by `ITSAppUsesNonExemptEncryption = NO`.
- **Screenshots:** `screenshots/en-US/`: five on a 6.9" iPhone (1320 × 2868), the same five scaled to 6.3" (1206 × 2622, `iphone63-*`), four on the iPhone Duo's inner screen (2007 × 2853) and four on a 13" iPad (2064 × 2752), since the app runs on iPad. fastlane files each by its size. Export from Paper drops PNGs with an alpha channel, which Apple refuses: flatten them (`magick f.png -alpha remove -alpha off f.png`).
- **Header and Search Results art:** `product_page/header.jpg` (5244 × 2950) and `product_page/search-results.jpg` (3840 × 2560), from Paper's Store page. No API takes them, so they are dragged into the version page by hand, under Header and Search Results.

## Retaking the screenshots

Each shot is a real capture framed on Paper's Store page ("Wain — Design System"), so a change to a screen shown means a retake:

1. Seed and start a scratch server: `python3 apps/ios/scripts/store_seed.py /private/tmp/wain-store`, then the two commands its docstring gives.
2. On an iPhone 17 Pro Max and a 13-inch iPad simulator, set the region to US English (so the clock reads 9:41) and override the status bar: `xcrun simctl status_bar <udid> override --time 9:41 --batteryState discharging --batteryLevel 100 --wifiBars 3 --cellularBars 4`, and dark mode with `xcrun simctl ui <udid> appearance dark`.
3. Run `StoreShotsTests` on each, with `TEST_RUNNER_WAIN_URL=ws://127.0.0.1:<port>` and `TEST_RUNNER_WAIN_TOKEN` from the seed. Build signed as usual: without signing the app has no Keychain, and the server refuses its empty token.
4. On the iPhone Duo, XCTest's screenshots of the inner screen come back black, and its wide tab bar puts Routines under More, so drive it by hand: posture open, a quarter turn to portrait, pair with the same `wain://connect` link, and capture with `xcrun simctl io <udid> screenshot --display=3`.
5. Export the attachments (`xcrun xcresulttool export attachments`), drop each into its Paper frame, and export the frames at 1x. The Home and Task frames also lift one card out of the screen (the permission card, the task's result); cut it from the same capture, or it disagrees with the screen behind it.
