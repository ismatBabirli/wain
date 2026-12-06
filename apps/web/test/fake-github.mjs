import { createHash, createVerify, randomBytes } from "node:crypto";
import { createServer } from "node:http";

/// A stand-in for the GitHub REST calls the Wain GitHub App makes
/// (https://docs.github.com/en/rest/apps). It checks the app's JWT against
/// `publicKey`, refuses a token request outside its installation or beyond the
/// app's permissions, and lets a token reach only the repos and calls it was
/// minted for, so a call that would fail on GitHub fails here too.
///
/// State a test sets:
/// - `installations`: id → {account: {id, login, type}, selection, suspended?, noMembers?}
/// - `repos`: id → {name, installation, unpicked?, public?, branch?, files?, empty?},
///   `unpicked` being on the installation's account but left out of its chosen
///   list, `public` readable by any token, as GitHub lets one, `files` path → text on its default branch (`main` unless `branch`
///   says), `empty` a repo with no commits yet
/// - `users`: id → {login, push: Set of repo ids, admin: Set of org logins}
/// - `moved`: an old `owner/name`, lower case → the repo id it moved to, which
///   GitHub answers with a 301 to the repo by id, as for a transfer or rename

const APP_PERMISSIONS = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  checks: "read",
  statuses: "read",
  actions: "read",
  metadata: "read",
  members: "read",
};
const LEVEL = { read: 1, write: 2 };
const TOKEN_KEYS = new Set(["repositories", "repository_ids", "permissions"]);
export const APP_PAGE = "https://github.com/apps/wain-test";

export async function fakeGitHub({ appId, publicKey }) {
  const installations = new Map();
  const repos = new Map();
  const users = new Map();
  const moved = new Map();
  const tokens = new Map();
  const calls = [];

  const ok = (res, status, body) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(status === 204 ? undefined : JSON.stringify(body));
  };
  const fail = (res, status, message) => ok(res, status, { message, status: String(status) });

  function appAuth(header) {
    const [head, body, sig] = (header ?? "").replace(/^Bearer /, "").split(".");
    if (!sig) return false;
    const good = createVerify("RSA-SHA256").update(`${head}.${body}`).verify(publicKey, Buffer.from(sig, "base64url"));
    if (!good) return false;
    const claims = JSON.parse(Buffer.from(body, "base64url").toString());
    const now = Date.now() / 1000;
    return claims.iss === appId && claims.exp > now && claims.iat <= now && claims.exp - claims.iat <= 600;
  }

  const byName = (name) => [...repos.entries()].find(([, r]) => r.name.toLowerCase() === name.toLowerCase());
  const installView = (id) => {
    const i = installations.get(id);
    const settings = i.account.type === "Organization" ? `organizations/${i.account.login}/settings` : "settings";
    return {
      id,
      account: { id: i.account.id, login: i.account.login, type: i.account.type },
      repository_selection: i.selection,
      suspended_at: i.suspended ? "2026-12-01T00:00:00Z" : null,
      html_url: `https://github.com/${settings}/installations/${id}`,
    };
  };
  const repoView = (id) => ({ id, full_name: repos.get(id).name, default_branch: repos.get(id).branch ?? "main" });
  const blobSha = (text) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
  // What an installation reaches: every repo on it but the unpicked.
  const reach = (installation) => [...repos.entries()].filter(([, r]) => r.installation === installation && !r.unpicked);

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://github");
    const path = url.pathname;
    const body = raw ? JSON.parse(raw) : undefined;
    const call = { method: req.method, path, body };
    calls.push(call);
    res.on("finish", () => (call.status = res.statusCode));
    if (fake.outage?.test(path)) return fail(res, 503, "Service Unavailable");
    if (req.headers["x-github-api-version"] !== "2022-11-28") return fail(res, 400, "no api version");
    const jwt = () => appAuth(req.headers.authorization);
    const badJwt = () => fail(res, 401, "A JSON web token could not be decoded");

    let m;
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)(\/.*)?$/)) && moved.has(m[1].toLowerCase())) {
      const to = `${fake.url}/repositories/${moved.get(m[1].toLowerCase())}${m[2] ?? ""}${url.search}`;
      res.writeHead(301, { Location: to, "Content-Type": "application/json" });
      return res.end(JSON.stringify({ message: "Moved Permanently", url: to }));
    }
    if (path === "/app" && req.method === "GET") {
      if (!jwt()) return badJwt();
      return ok(res, 200, { id: Number(appId), slug: "wain-test", html_url: APP_PAGE });
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/installation$/)) && req.method === "GET") {
      if (!jwt()) return badJwt();
      const found = byName(m[1]);
      if (!found || !installations.has(found[1].installation)) return fail(res, 404, "Not Found");
      return ok(res, 200, installView(found[1].installation));
    }
    if ((m = path.match(/^\/repositories\/(\d+)\/installation$/)) && req.method === "GET") {
      if (!jwt()) return badJwt();
      const repo = repos.get(Number(m[1]));
      if (!repo || !installations.has(repo.installation)) return fail(res, 404, "Not Found");
      return ok(res, 200, installView(repo.installation));
    }
    if ((m = path.match(/^\/(orgs|users)\/([^/]+)\/installation$/)) && req.method === "GET") {
      if (!jwt()) return badJwt();
      const type = m[1] === "orgs" ? "Organization" : "User";
      const found = [...installations.entries()].find(
        ([, i]) => i.account.type === type && i.account.login.toLowerCase() === decodeURIComponent(m[2]).toLowerCase(),
      );
      return found ? ok(res, 200, installView(found[0])) : fail(res, 404, "Not Found");
    }
    if ((m = path.match(/^\/app\/installations\/(\d+)$/)) && req.method === "GET") {
      if (!jwt()) return badJwt();
      return installations.has(Number(m[1])) ? ok(res, 200, installView(Number(m[1]))) : fail(res, 404, "Not Found");
    }
    if ((m = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/)) && req.method === "POST") {
      if (!jwt()) return badJwt();
      const id = Number(m[1]);
      const inst = installations.get(id);
      if (!inst) return fail(res, 404, "Not Found");
      if (inst.suspended) return fail(res, 403, "This installation has been suspended");
      if (Object.keys(body ?? {}).some((k) => !TOKEN_KEYS.has(k))) return fail(res, 422, "unknown key");
      const reached = new Map(reach(id));
      let ids = null;
      if (body?.repository_ids || body?.repositories) {
        ids = body.repository_ids ?? body.repositories.map((n) => [...reached.entries()].find(([, r]) => r.name.split("/")[1] === n)?.[0]);
        if (!ids.length || ids.some((r) => !reached.has(r))) {
          return fail(res, 422, "There is at least one repository that does not exist or is not accessible");
        }
      }
      const granted = { ...APP_PERMISSIONS };
      if (inst.noMembers) delete granted.members;
      const permissions = body?.permissions ?? granted;
      for (const [k, v] of Object.entries(permissions)) {
        if (!granted[k] || LEVEL[v] > LEVEL[granted[k]]) {
          return fail(res, 422, "The permissions requested are not granted to this installation.");
        }
      }
      const token = `ghs_${randomBytes(18).toString("hex")}`;
      const expires_at = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
      tokens.set(token, { installation: id, ids: ids && new Set(ids), permissions, revoked: false });
      return ok(res, 201, { token, expires_at, permissions });
    }

    const held = tokens.get((req.headers.authorization ?? "").replace(/^Bearer /, ""));
    if (!held || held.revoked) return fail(res, 401, "Bad credentials");
    const reachable = (id) => repos.get(id)?.installation === held.installation && !repos.get(id).unpicked && (!held.ids || held.ids.has(id));

    if (path === "/installation/token" && req.method === "DELETE") {
      held.revoked = true;
      return ok(res, 204);
    }
    if ((m = path.match(/^\/user\/(\d+)$/)) && req.method === "GET") {
      const user = users.get(Number(m[1]));
      return user ? ok(res, 200, { id: Number(m[1]), login: user.login }) : fail(res, 404, "Not Found");
    }
    // Any token reads a public repo, reached or not.
    const readable = (id) => reachable(id) || Boolean(repos.get(id)?.public);
    if ((m = path.match(/^\/repositories\/(\d+)$/)) && req.method === "GET") {
      const id = Number(m[1]);
      return readable(id) ? ok(res, 200, repoView(id)) : fail(res, 404, "Not Found");
    }
    if (path === "/installation/repositories" && req.method === "GET") {
      const all = reach(held.installation).filter(([id]) => reachable(id));
      const per = Number(url.searchParams.get("per_page") ?? 30);
      const page = Number(url.searchParams.get("page") ?? 1);
      const repositories = all
        .slice((page - 1) * per, page * per)
        .map(([id, r]) => ({ id, full_name: r.name, private: Boolean(r.private) }));
      return ok(res, 200, { total_count: all.length, repositories });
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)$/)) && req.method === "GET") {
      const found = byName(m[1]);
      return found && readable(found[0]) ? ok(res, 200, repoView(found[0])) : fail(res, 404, "Not Found");
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/git\/(trees|blobs)\/([^/]+)$/)) && req.method === "GET") {
      const found = byName(m[1]);
      if (!found || !reachable(found[0])) return fail(res, 404, "Not Found");
      if (!held.permissions.contents) return fail(res, 403, "Resource not accessible by integration");
      const r = found[1];
      if (r.empty) return fail(res, 409, "Git Repository is empty.");
      const files = Object.entries(r.files ?? {});
      if (m[2] === "trees") {
        if (decodeURIComponent(m[3]) !== (r.branch ?? "main")) return fail(res, 404, "Not Found");
        const dirs = new Set(files.flatMap(([p]) => p.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"))));
        const tree = [
          ...[...dirs].map((p) => ({ path: p, mode: "040000", type: "tree", sha: blobSha(p) })),
          ...files.map(([p, text]) => ({ path: p, mode: "100644", type: "blob", sha: blobSha(text), size: Buffer.byteLength(text) })),
        ];
        return ok(res, 200, { sha: blobSha(r.name), tree, truncated: false });
      }
      const file = files.find(([, text]) => blobSha(text) === m[3]);
      if (!file) return fail(res, 404, "Not Found");
      return ok(res, 200, { sha: m[3], encoding: "base64", content: Buffer.from(file[1]).toString("base64"), size: Buffer.byteLength(file[1]) });
    }
    if ((m = path.match(/^\/repos\/([^/]+\/[^/]+)\/collaborators\/([^/]+)\/permission$/)) && req.method === "GET") {
      const found = byName(m[1]);
      if (found && !reachable(found[0]) && readable(found[0])) return fail(res, 403, "Resource not accessible by integration");
      if (!found || !reachable(found[0])) return fail(res, 404, "Not Found");
      const user = [...users.entries()].find(([, u]) => u.login === decodeURIComponent(m[2]));
      if (!user) return fail(res, 404, "Not Found");
      const push = user[1].push.has(found[0]);
      return ok(res, 200, {
        permission: push ? "write" : "read",
        user: { login: user[1].login, id: user[0], permissions: { pull: true, push, admin: false } },
      });
    }
    if ((m = path.match(/^\/orgs\/([^/]+)\/memberships\/([^/]+)$/)) && req.method === "GET") {
      const org = decodeURIComponent(m[1]).toLowerCase();
      const inst = installations.get(held.installation);
      if (!held.permissions.members || inst.account.login.toLowerCase() !== org) {
        return fail(res, 403, "Resource not accessible by integration");
      }
      const user = [...users.values()].find((u) => u.login === decodeURIComponent(m[2]));
      if (!user || !(user.admin?.has(org) || user.member?.has(org))) return fail(res, 404, "Not Found");
      return ok(res, 200, { state: "active", role: user.admin?.has(org) ? "admin" : "member" });
    }
    return fail(res, 404, "Not Found");
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const fake = {
    url: `http://127.0.0.1:${server.address().port}`,
    // Paths matching it answer 503, as GitHub does on a bad day.
    outage: null,
    installations,
    repos,
    users,
    moved,
    tokens,
    calls,
    // Keep-alive sockets from the app would hold a plain close open.
    close: () => new Promise((r) => (server.close(r), server.closeAllConnections())),
  };
  return fake;
}
