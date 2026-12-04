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
    // One Wain Cloud task's machine (`lib/cloud/`). Its id outlives the
    // provider's machine under it: a task idle a day is saved as a snapshot,
    // its machine deleted, and made again from the snapshot at the next
    // message. Its serve token and heartbeat secret derive from the id.
    cloudMachine: {
      modelName: "cloud_machine",
      fields: {
        // The org holding the repo's GitHub owner, which pays. Restrict: the
        // row is the only record of a provider machine and its snapshot, so
        // it goes only after them.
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
        // `owner/name` on GitHub.
        slug: { type: "string", required: true },
        // A `MACHINES` id in `lib/plans.ts`.
        size: { type: "string", required: true },
        // The task's title at start, for usage lists.
        title: { type: "string", required: false },
        // `awake`, `paused`, `saved` or `deleted`.
        state: { type: "string", required: true },
        // The provider's machine; null while saved or deleted.
        providerId: { type: "string", required: false, unique: true },
        // `{snapshot, ready, asked}`: the provider's snapshot of the task's
        // disk, by name, once one has been asked for. Null keeps the machine.
        saved: { type: "json", required: false },
        // Since when its idle report says idle: starts the pause and save clocks.
        idleSince: { type: "date", required: false },
        // Why it is paused: `idle`, `silent` or `no_credit`.
        pausedFor: { type: "string", required: false },
        // Paused for no credit mid-turn: woken by itself once the org can pay,
        // to finish the turn, and never saved meanwhile.
        resumeTurn: { type: "boolean", required: true, defaultValue: false },
        createdAt: { type: "date", required: true, defaultValue: () => new Date() },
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
        // a restore onto a new provider machine.
        machineId: {
          type: "string",
          required: true,
          index: true,
          references: { model: "cloud_machine", field: "id", onDelete: "restrict" },
        },
        size: { type: "string", required: true },
        startedAt: { type: "date", required: true, defaultValue: () => new Date() },
        // Null while it runs.
        endedAt: { type: "date", required: false },
        // The machine's last heartbeat, or its start.
        lastSeenAt: { type: "date", required: false },
        perHourCents: { type: "number", required: true },
      },
      indexes: [{ fields: ["organizationId", "startedAt"] }],
    },
  },
} satisfies BetterAuthPlugin;
