import type { BetterAuthPlugin } from "better-auth";

/// Wain's own tables, declared as a Better Auth plugin so `pnpm db:migrate`
/// creates them beside the auth tables and one command keeps the database
/// whole. Nothing here adds endpoints; the rows are read and written with SQL.
///
/// `server` is a Wain server linked to an org. `serverAccess` is its allow
/// list: who may connect an assistant to it. A row there says nothing about
/// membership, so a check must also find the user in `member` — removing
/// someone from an org leaves their rows behind on purpose.
export const wainTables = {
  id: "wain-tables",
  schema: {
    server: {
      modelName: "server",
      fields: {
        organizationId: {
          type: "string",
          required: true,
          index: true,
          references: { model: "organization", field: "id", onDelete: "cascade" },
        },
        name: { type: "string", required: true },
        linkedBy: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "set null" },
        },
        linkedAt: { type: "date", required: true, defaultValue: () => new Date() },
        // The server's own credential, hashed. Lives on the row so deleting
        // the row — unlinking — revokes it with nothing else to remember.
        tokenHash: { type: "string", required: false, unique: true },
        // Moved at most once an hour as the server checks in; a link idle
        // past `SERVER_IDLE_DAYS` (`lib/link.ts`) is refused. Required with
        // a default so the migration starts every existing server's 90 days
        // at deploy rather than lapsing old ones at once.
        lastUsedAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
    },
    // A device-code link in flight: made by a server asking to be linked,
    // approved at /link, claimed by the server's poll and then deleted.
    serverLink: {
      modelName: "server_link",
      fields: {
        deviceCodeHash: { type: "string", required: true, unique: true },
        userCode: { type: "string", required: true, unique: true },
        name: { type: "string", required: true },
        // The row this server already holds, found by the credential it sent,
        // so approving moves that row rather than making a second one.
        serverId: {
          type: "string",
          required: false,
          references: { model: "server", field: "id", onDelete: "set null" },
        },
        // The credential that row held when the code was made. A claim moves
        // the row only while it still holds it, so a code minted under a
        // credential since replaced can't move the server again.
        serverTokenHash: { type: "string", required: false },
        expiresAt: { type: "date", required: true },
        organizationId: {
          type: "string",
          required: false,
          references: { model: "organization", field: "id", onDelete: "cascade" },
        },
        approvedBy: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "cascade" },
        },
        denied: { type: "boolean", required: true, defaultValue: false },
      },
    },
    // An app signed in to an account. Its own credential, hashed, good for
    // saying who you are and nothing else, and refused once `createdAt` is
    // past `APP_TOKEN_LIFE_DAYS` (`lib/link.ts`). No `expiresAt` column: the
    // migration would fill existing rows with now() and expire them all.
    appSession: {
      modelName: "app_session",
      fields: {
        userId: {
          type: "string",
          required: true,
          index: true,
          references: { model: "user", field: "id", onDelete: "cascade" },
        },
        tokenHash: { type: "string", required: true, unique: true },
        // The machine the app runs on, as its server named itself.
        name: { type: "string", required: true },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
        // `desktop`, `ios`, `android` or `cli`, as the app said at sign-in.
        app: { type: "string", required: true, defaultValue: "desktop" },
        // Moved at most once an hour, with where the app was seen from.
        lastUsedAt: { type: "date", required: false },
        ip: { type: "string", required: false },
        location: { type: "string", required: false },
      },
    },
    // Every rate limit on the site (`lib/rate.ts`): one counter per phone
    // handle or caller address, hashed, keyed on `id`. Named for the push
    // relay, its first user. Nothing of a message is ever kept.
    pushRate: {
      modelName: "push_rate",
      fields: {
        windowStart: { type: "number", required: true },
        count: { type: "number", required: true },
      },
    },
    // The Wain GitHub App's install on one GitHub user or org (#254), kept
    // once per owner however many Wain orgs hold it. Keyed on GitHub's
    // account id, since a login can be renamed; `login` follows GitHub's.
    githubInstallation: {
      modelName: "github_installation",
      fields: {
        githubAccountId: { type: "number", bigint: true, required: true, unique: true },
        login: { type: "string", required: true },
        installationId: { type: "number", bigint: true, required: true, unique: true },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
        updatedAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
    },
    // A GitHub owner a Wain org holds, whose repos run their Cloud tasks in
    // that org. Written only by `lib/cloud/github-owners.ts`, once `verifiedBy`
    // proved on GitHub that they are the account or administer the org. Two
    // orgs may hold one owner.
    orgGithubAccount: {
      modelName: "org_github_account",
      fields: {
        // No index of its own: the unique pair below leads with it.
        organizationId: {
          type: "string",
          required: true,
          references: { model: "organization", field: "id", onDelete: "cascade" },
        },
        githubAccountId: { type: "number", bigint: true, required: true, index: true },
        login: { type: "string", required: true },
        verifiedBy: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "set null" },
        },
        verifiedAt: { type: "date", required: true, defaultValue: () => new Date() },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
      indexes: [{ fields: ["organizationId", "githubAccountId"], unique: true }],
    },
    serverAccess: {
      modelName: "server_access",
      fields: {
        serverId: {
          type: "string",
          required: true,
          references: { model: "server", field: "id", onDelete: "cascade" },
        },
        userId: {
          type: "string",
          required: true,
          references: { model: "user", field: "id", onDelete: "cascade" },
        },
      },
      indexes: [{ fields: ["serverId", "userId"], unique: true }],
    },
    // One Wain Cloud machine (`lib/cloud/`): a task's, or a bot's own (#258).
    // Its id outlives the provider's machine under it: a task idle a day is
    // saved as a snapshot, its machine deleted, and made again from the
    // snapshot at the next message; a bot's only ever pauses. Its serve token
    // and heartbeat secret derive from the id.
    cloudMachine: {
      modelName: "cloud_machine",
      fields: {
        // The org holding the repo's GitHub owner, or the bot's org, which
        // pays. Restrict: the row is the only record of a provider machine and
        // its snapshot, so it goes only after them.
        organizationId: {
          type: "string",
          required: true,
          index: true,
          references: { model: "organization", field: "id", onDelete: "restrict" },
        },
        // Who started it: they and the org's owners and admins act on it.
        userId: {
          type: "string",
          required: false,
          index: true,
          references: { model: "user", field: "id", onDelete: "set null" },
        },
        // `task`, one task's machine, or `bot`, a bot's own, which is never
        // saved for being idle and wakes for its routines.
        kind: { type: "string", required: true, defaultValue: "task" },
        // `owner/name` on GitHub; empty for a bot's, which no one repo owns.
        slug: { type: "string", required: true },
        // The repo's GitHub id, which outlives a rename: how the machine finds
        // its project's env (#259). Null on rows from before it was kept.
        repoId: { type: "number", bigint: true, required: false },
        // A `MACHINES` id in `lib/plans.ts`.
        size: { type: "string", required: true },
        // The task's title at start, or the bot's name, kept current by its
        // machine's heartbeat, for usage lists and the bot's server row.
        title: { type: "string", required: false },
        // A bot's face, `{shape, hue}`, as its machine last reported it.
        avatar: { type: "json", required: false },
        // A bot's next routine, off its heartbeat: a paused bot is woken just
        // before it. Cleared at every wake until a heartbeat names one again.
        wakeAt: { type: "date", required: false },
        // A bot's routines Cloud held back: `{waiting, skipped}`, the time of
        // one waiting for a free machine and the ones skipped for money, each
        // with the line its chat shows, until the machine takes them.
        routines: { type: "json", required: false },
        // A bot's disk is at its largest and full.
        diskFull: { type: "boolean", required: true, defaultValue: false },
        // On a task's machine, the bot's own machine that started it (#258),
        // which alone may wake or delete it.
        botId: { type: "string", required: false },
        // `awake`, `paused`, `saved` or `deleted`.
        state: { type: "string", required: true },
        // The provider's machine; null while saved or deleted.
        providerId: { type: "string", required: false, unique: true },
        // The idempotent start request and its provider operation while wake is unresolved.
        providerStart: { type: "json", required: false },
        // `{snapshot, ready, asked}`: the provider's snapshot of the task's
        // disk, by name, once one has been asked for. Null keeps the machine.
        saved: { type: "json", required: false },
        // A claimed Delete keeps its original provider resources until they are confirmed gone.
        retirement: { type: "json", required: false },
        // Since when its idle report says idle: starts the pause and save clocks.
        idleSince: { type: "date", required: false },
        // Why it is paused: `idle`, `silent`, `no_credit`, or `plan` for a
        // bot whose org left Plus or Pro.
        pausedFor: { type: "string", required: false },
        manualPauseId: { type: "string", required: false },
        // Paused for no credit mid-turn: woken by itself once the org can pay,
        // to finish the turn, and never saved meanwhile.
        resumeTurn: { type: "boolean", required: true, defaultValue: false },
        // Why a deleted row was deleted by Wain rather than by its task's
        // settle: `lapsed`, after 30 days with no plan and no credit;
        // `left_on_boat`, settled while its Boat could not be reached.
        deletedFor: { type: "string", required: false },
        // Whose machine it is: `cloud`, Wain's provider, billed by Wain; or
        // `boat`, the starter's own Boat account (#260), billed by Boat.
        host: { type: "string", required: true, defaultValue: "cloud" },
        // The Boat account a `boat` machine was made on, so a connection to
        // another account never reaches it.
        boatAccountId: { type: "string", required: false },
        // Since when a `boat` machine has been awake, for its task's menu:
        // Wain keeps no runs for a machine Boat bills.
        awakeSince: { type: "date", required: false },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
        updatedAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
    },
    // An org's Cloud choices that aren't billing: the size a bot made on
    // Cloud starts at (#258). No row reads as every default.
    cloudSettings: {
      modelName: "cloud_settings",
      fields: {
        organizationId: {
          type: "string",
          required: true,
          unique: true,
          references: { model: "organization", field: "id", onDelete: "cascade" },
        },
        // A `MACHINES` id; null for `DEFAULT_MACHINE`.
        botSize: { type: "string", required: false },
        updatedAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
    },
    // An API key a user brings to Wain Cloud for one model provider (#257),
    // sealed by `lib/cloud/vault.ts`; written and read by `lib/cloud/accounts.ts`
    // alone. The user's, never an org's. A subscription sign-in is never
    // kept here or anywhere else on the site: it lives on the machine.
    agentKey: {
      modelName: "agent_key",
      fields: {
        // No index of its own: the unique pair below leads with it.
        userId: {
          type: "string",
          required: true,
          references: { model: "user", field: "id", onDelete: "cascade" },
        },
        // `anthropic` or `openai`.
        provider: { type: "string", required: true },
        sealed: { type: "string", required: true },
        // The key's last four characters, the only part ever shown again.
        last4: { type: "string", required: true },
        // Whether Cloud tasks sign in with it, or the agent signs in on each machine.
        useOnCloud: { type: "boolean", required: true, defaultValue: true },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
        // When the key was last set.
        updatedAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
      indexes: [{ fields: ["userId", "provider"], unique: true }],
    },
    // A user's own Boat account for Your Boat (#260), by API key or Boat's
    // sign-in, sealed by `lib/cloud/vault.ts`; written and read by
    // `lib/cloud/boat-account.ts` alone. The user's, never an org's.
    boatAccount: {
      modelName: "boat_account",
      fields: {
        userId: {
          type: "string",
          required: true,
          unique: true,
          references: { model: "user", field: "id", onDelete: "cascade" },
        },
        // `key` or `sign_in`.
        way: { type: "string", required: true },
        // `{key}` or `{access, refresh}`, sealed.
        sealed: { type: "string", required: true },
        // When a sign-in's access token runs out; refreshed shortly before.
        accessExpiresAt: { type: "date", required: false },
        // Boat's own id and name for the account, as `GET /me` gives them.
        accountId: { type: "string", required: true },
        accountName: { type: "string", required: true },
        // Why Boat stopped taking it: `key_refused` or `sign_in_ended`.
        brokenFor: { type: "string", required: false },
        checkedAt: { type: "date", required: true, defaultValue: () => new Date() },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
        updatedAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
    },
    // An org's Wain Cloud billing (#255, `lib/cloud/ledger.ts`): its plan, the
    // month it is in, and how much of the month's included time and of its
    // credit its machines have spent, settled up to `settledAt`. Use past
    // `settledAt` is read off `machine_run` and settled only when something
    // it is spent against changes: a purchase, a takeback, a plan change or
    // the month's end. Written under the org's billing lock.
    cloudBilling: {
      modelName: "cloud_billing",
      fields: {
        // Restrict: money records outlive nothing quietly.
        organizationId: {
          type: "string",
          required: true,
          unique: true,
          references: { model: "organization", field: "id", onDelete: "restrict" },
        },
        // A `PLANS` id in `lib/plans.ts`: `free` once a plan has ended.
        plan: { type: "string", required: true },
        // `active`, or `past_due` while Dodo retries a renewal.
        status: { type: "string", required: true },
        periodStart: { type: "date", required: true },
        periodEnd: { type: "date", required: true },
        // This month's included time, and the plan it came from: none until
        // the month is paid for, and less after a refund takes some back.
        includedCents: { type: "number", required: true, defaultValue: 0 },
        includedPlan: { type: "string", required: false },
        includedUsedCents: { type: "number", required: true, defaultValue: 0 },
        // Credit spent this month, also a `usage` row in `cloud_credit` each.
        creditUsedCents: { type: "number", required: true, defaultValue: 0 },
        settledAt: { type: "date", required: true },
        // One Dodo customer per org, so its portal shows that org's alone.
        dodoCustomerId: { type: "string", required: false, unique: true },
        dodoSubscriptionId: { type: "string", required: false, unique: true },
        // The plan ends at `periodEnd`, or moves to `nextPlan` there.
        cancelAtPeriodEnd: { type: "boolean", required: true, defaultValue: false },
        nextPlan: { type: "string", required: false },
        // Since when the org has had no paid plan and no credit while holding
        // something on Cloud: what it holds is deleted 30 days on.
        outSince: { type: "date", required: false },
        // When that last happened.
        lapsedAt: { type: "date", required: false },
        // The paid plan the org last had and when it ended, for "Plus ended 1 Jan".
        endedPlan: { type: "string", required: false },
        endedAt: { type: "date", required: false },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
        updatedAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
    },
    // An org's credit, one row per change: a pack bought, the trial, credit
    // spent in a settle (`usage`, negative), a refund or dispute taking some
    // back (`takeback`, negative), or a `grant` made by hand. The balance is
    // the sum and never goes below zero: use past it is never charged.
    cloudCredit: {
      modelName: "cloud_credit",
      fields: {
        organizationId: {
          type: "string",
          required: true,
          index: true,
          references: { model: "organization", field: "id", onDelete: "restrict" },
        },
        amountCents: { type: "number", required: true },
        kind: { type: "string", required: true },
        // The `cloud_payment` a pack or trial came from, or a takeback takes from.
        paymentId: { type: "string", required: false, index: true },
        // The Dodo object that made the row (a payment, refund or dispute), so
        // each is credited or taken back once.
        sourceId: { type: "string", required: false, unique: true },
        // A `usage` row's month.
        periodStart: { type: "date", required: false },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
    },
    // A Dodo payment and what it bought: a plan's month (`boughtCents` of
    // included time), a credit pack, or the trial's card check. Keyed on
    // Dodo's payment id. A refund or dispute takes back its share, never
    // more than it bought and never more than is left.
    cloudPayment: {
      modelName: "cloud_payment",
      fields: {
        organizationId: {
          type: "string",
          required: true,
          index: true,
          references: { model: "organization", field: "id", onDelete: "restrict" },
        },
        userId: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "set null" },
        },
        // `plan`, `credit` or `trial`.
        kind: { type: "string", required: true },
        // A plan payment's `PLANS` id, for its receipt's line; null on rows
        // from before it was kept.
        plan: { type: "string", required: false },
        boughtCents: { type: "number", required: true },
        // What Dodo charged, tax included, in `currency`: a refund's share is
        // its amount over this.
        totalCents: { type: "number", required: true },
        currency: { type: "string", required: true },
        paidAt: { type: "date", required: true },
        takenBackCents: { type: "number", required: true, defaultValue: 0 },
      },
    },
    // A trial taken: once per org and once per user, by the unique columns.
    cloudTrial: {
      modelName: "cloud_trial",
      fields: {
        organizationId: {
          type: "string",
          required: true,
          unique: true,
          references: { model: "organization", field: "id", onDelete: "restrict" },
        },
        userId: {
          type: "string",
          required: false,
          unique: true,
          references: { model: "user", field: "id", onDelete: "set null" },
        },
        // The $1 card check, refunded at once; the sweep retries a refund Dodo
        // refused until `refundedAt` is set.
        paymentId: { type: "string", required: true, unique: true },
        refundedAt: { type: "date", required: false },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
    },
    // A Dodo checkout Wain started, keyed on Dodo's session id: what it sells
    // and to whom, read back when its payment lands, and the Cloud terms the
    // buyer accepted to start it.
    cloudCheckout: {
      modelName: "cloud_checkout",
      fields: {
        organizationId: {
          type: "string",
          required: true,
          index: true,
          references: { model: "organization", field: "id", onDelete: "restrict" },
        },
        userId: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "set null" },
        },
        // `plan`, `credit` or `trial`; `plan` names a `PLANS` id, `cents` a pack.
        kind: { type: "string", required: true },
        plan: { type: "string", required: false },
        cents: { type: "number", required: false },
        // The version of the Cloud terms accepted.
        terms: { type: "string", required: true },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
    },
    // A person's acceptance of one version of the Wain Cloud terms
    // (`lib/cloud/terms.ts`), the first one kept: at a checkout or on
    // connecting their own Boat. Theirs, never an org's.
    cloudTermsAcceptance: {
      modelName: "cloud_terms_acceptance",
      fields: {
        userId: {
          type: "string",
          required: true,
          references: { model: "user", field: "id", onDelete: "cascade" },
        },
        // The `CLOUD_TERMS` accepted.
        version: { type: "string", required: true },
        // `checkout` or `boat`.
        via: { type: "string", required: true },
        acceptedAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
      indexes: [{ fields: ["userId", "version"], unique: true }],
    },
    // Each Dodo webhook applied, keyed on its `webhook-id`, which a redelivery
    // repeats: written in the transaction that applies it.
    cloudBillingEvent: {
      modelName: "cloud_billing_event",
      fields: {
        type: { type: "string", required: true },
        organizationId: {
          type: "string",
          required: false,
          index: true,
          references: { model: "organization", field: "id", onDelete: "set null" },
        },
        objectId: { type: "string", required: false },
        receivedAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
    },
    // A billing warning sent: `kind` once per `key` (the month, or the start
    // of a 30-day clock), claimed by inserting the row.
    cloudNotice: {
      modelName: "cloud_notice",
      fields: {
        organizationId: {
          type: "string",
          required: true,
          references: { model: "organization", field: "id", onDelete: "cascade" },
        },
        kind: { type: "string", required: true },
        key: { type: "string", required: true },
        sentAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
      indexes: [{ fields: ["organizationId", "kind", "key"], unique: true }],
    },
    // A repo an org uses on Wain Cloud, and its setup (#259, `lib/cloud/projects.ts`):
    // env, runtime, install and apps, each filled from the repo and marked
    // Detected until someone edits it. Its base is its newest `ready` build.
    // Cascade: a base needs Cloud history to exist, which keeps the org itself.
    cloudProject: {
      modelName: "cloud_project",
      fields: {
        // No index of its own: the unique pair below leads with it.
        organizationId: {
          type: "string",
          required: true,
          references: { model: "organization", field: "id", onDelete: "cascade" },
        },
        // GitHub's id, which outlives a rename; `slug` follows GitHub's name.
        repoId: { type: "number", bigint: true, required: true },
        slug: { type: "string", required: true },
        // The default branch, as last read from GitHub: what a build clones.
        branch: { type: "string", required: true },
        // The env values as one JSON object, sealed by `lib/cloud/vault.ts`;
        // null with none. `envNames` lists them without opening anything.
        env: { type: "string", required: false },
        envNames: { type: "json", required: true },
        // `[{tool, version}]`, a `TOOLS` id in `lib/cloud/detect.ts` each.
        runtime: { type: "json", required: true },
        install: { type: "string", required: true },
        // `[{name, path, build, test, enabled}]`.
        apps: { type: "json", required: true },
        // The parts still as Wain read them: some of `env`, `runtime`,
        // `install`, `apps`. Detect again changes only these.
        detected: { type: "json", required: true },
        // When the setup last changed: a base built before it is out of date.
        setupAt: { type: "date", required: true, defaultValue: () => new Date() },
        createdBy: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "set null" },
        },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
      indexes: [{ fields: ["organizationId", "repoId"], unique: true }],
    },
    // One build of a project's base (`lib/cloud/bases.ts`): a machine runs the
    // setup, and once every step passes its disk is saved as `snapshot`. Its
    // machine is metered as a `machine_run` named by `buildId`.
    cloudBaseBuild: {
      modelName: "cloud_base_build",
      fields: {
        projectId: {
          type: "string",
          required: true,
          index: true,
          references: { model: "cloud_project", field: "id", onDelete: "cascade" },
        },
        // `building`, `ready`, `failed`, `cancelled` or `stopped` (out of credit).
        status: { type: "string", required: true },
        // While building: `machine` (starting it), `running`, or `saving` its disk.
        phase: { type: "string", required: false },
        // `[{kind, name, app, state, ms, log}]`, `log` its newest lines, masked.
        steps: { type: "json", required: true },
        // `{branch, runtime, install, apps}` as they were at the start, which
        // the steps were planned from.
        setup: { type: "json", required: true },
        // Why it ended other than a step failing: a timeout, no credit.
        reason: { type: "string", required: false },
        // The commit it built, once cloned.
        commit: { type: "string", required: false },
        // The provider's machine while it builds.
        providerId: { type: "string", required: false },
        // The provider snapshot it saved; cleared once a newer base replaces it.
        snapshot: { type: "string", required: false },
        startedBy: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "set null" },
        },
        startedAt: { type: "date", required: true, defaultValue: () => new Date() },
        // Moved whenever its machine shows something new: an hour still ends it.
        progressAt: { type: "date", required: true, defaultValue: () => new Date() },
        endedAt: { type: "date", required: false },
      },
    },
    // Who revealed or changed which env names on a project, and when. Never a value.
    cloudProjectActivity: {
      modelName: "cloud_project_activity",
      fields: {
        projectId: {
          type: "string",
          required: true,
          index: true,
          references: { model: "cloud_project", field: "id", onDelete: "cascade" },
        },
        userId: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "set null" },
        },
        // `reveal`, `set` or `remove`.
        action: { type: "string", required: true },
        names: { type: "json", required: true },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
      },
    },
    // One Cloud machine's awake period, start to end: the one record usage
    // and billing read. An open run counts to `lastSeenAt` plus a grace, never
    // to now, so a machine that went quiet stops costing. `perHourCents` is
    // its size's rate when it started, so a later price change never rewrites
    // what a run cost. One open run per machine: every run opens in
    // `meter.ts`'s `admit`, under the org's lock.
    machineRun: {
      modelName: "machine_run",
      fields: {
        // Restrict: what an org was billed outlives anything deleted.
        organizationId: {
          type: "string",
          required: true,
          references: { model: "organization", field: "id", onDelete: "restrict" },
        },
        // Who started or woke it.
        userId: {
          type: "string",
          required: false,
          references: { model: "user", field: "id", onDelete: "set null" },
        },
        // The `cloud_machine` it woke, so one task's runs stay together across
        // a restore onto a new provider machine. Null on a base build's run.
        machineId: {
          type: "string",
          required: false,
          index: true,
          references: { model: "cloud_machine", field: "id", onDelete: "restrict" },
        },
        // The `cloud_base_build` whose machine it is (#259). No reference: a
        // build goes with its project, and what it cost must not.
        buildId: { type: "string", required: false, index: true },
        size: { type: "string", required: true },
        startedAt: { type: "date", required: true, defaultValue: () => new Date() },
        // Null while it runs.
        endedAt: { type: "date", required: false },
        // The machine's last heartbeat, or its start.
        lastSeenAt: { type: "date", required: false },
        perHourCents: { type: "number", required: true },
      },
      // Billing reads an org's runs still open or ended since its last settle
      // on every heartbeat, and the wake job every org's of the last quarter
      // hour. Listed here rather than as `index: true`, which `auth migrate`
      // adds only with a new column.
      indexes: [{ fields: ["organizationId", "startedAt"] }, { fields: ["organizationId", "endedAt"] }, { fields: ["endedAt"] }],
    },
  },
} satisfies BetterAuthPlugin;
