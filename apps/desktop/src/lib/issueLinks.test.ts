import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown, type Components } from "streamdown";
import { describe, expect, it, vi } from "vitest";

import type { IssueDetail, LinearWorkspace } from "@/types/events";

import fixture from "./issueLinks.fixture.json";
import { classifyIssueUrl, findIssueRefs, routeIssueLink, type RouteContext } from "./issueLinks";
import { agentRehypePlugins, BARE_ISSUE_ATTR } from "./markdownPlugins";

const decode = (s: string) =>
  s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

/// Streamdown draws a link as a button; `Markdown`'s own anchor reads the same
/// two props this one writes out.
function Anchor(props: ComponentProps<"a">) {
  const bare = (props as Record<string, unknown>)[BARE_ISSUE_ATTR];
  return createElement("a", { href: props.href, [BARE_ISSUE_ATTR]: bare }, props.children);
}

/// Every issue, PR or ticket link an agent's message renders with, through the
/// whole pipeline an agent's message takes.
function linksIn(markdown: string, workspace: LinearWorkspace | null) {
  const html = renderToStaticMarkup(
    createElement(
      Streamdown,
      { mode: "static", rehypePlugins: agentRehypePlugins(workspace), components: { a: Anchor } as Components },
      markdown,
    ),
  );
  return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].flatMap(([, attrs, inner]) => {
    const url = decode(/href="([^"]*)"/.exec(attrs)?.[1] ?? "");
    const target = classifyIssueUrl(url);
    if (!target) return [];
    const text = decode(inner.replace(/<[^>]*>/g, ""));
    return [{ text, url, kind: target.kind, identifier: target.identifier, bare: attrs.includes(`${BARE_ISSUE_ATTR}=`) }];
  });
}

describe("the shared fixture", () => {
  for (const c of fixture.cases) {
    it(c.name, () => {
      const workspace = "workspace" in c ? (c.workspace as LinearWorkspace | null) : fixture.workspace;
      expect(linksIn(c.markdown, workspace)).toEqual(c.links);
    });
  }

  for (const { url, target } of fixture.urls) {
    it(`classifies ${url}`, () => {
      expect(classifyIssueUrl(url)).toEqual(target);
    });
  }
});

describe("findIssueRefs", () => {
  it("links nothing Linear with no team keys", () => {
    expect(findIssueRefs("PLO-637", { urlKey: "acme", teamKeys: [] })).toEqual([]);
  });

  it("answers in order when both shapes are in one run", () => {
    const found = findIssueRefs("acme/app#2 then PLO-1", fixture.workspace);
    expect(found.map((f) => f.href)).toEqual([
      "https://github.com/acme/app/issues/2",
      "https://linear.app/acme/issue/PLO-1",
    ]);
  });
});

const detail = (over: Partial<IssueDetail>): IssueDetail =>
  ({
    tracker: "linear",
    id: "uuid-1",
    identifier: "PLO-637",
    title: "App Attest",
    url: "https://linear.app/acme/issue/PLO-637/app-attest",
    ...over,
  }) as IssueDetail;

function ctx(over: Partial<RouteContext> = {}): RouteContext {
  return {
    workspace: fixture.workspace,
    githubConnected: true,
    attachedRepos: async () => ["Acme/App"],
    read: async () => detail({}),
    timeoutMs: 50,
    ...over,
  };
}

const ticket = classifyIssueUrl("https://linear.app/acme/issue/PLO-637")!;
const issue = classifyIssueUrl("https://github.com/acme/app/issues/12")!;

describe("routeIssueLink", () => {
  it("opens a readable ticket in the workspace on the Issues page", async () => {
    expect(await routeIssueLink(ticket, ctx())).toEqual({
      issue: {
        tracker: "linear",
        id: "uuid-1",
        identifier: "PLO-637",
        title: "App Attest",
        url: "https://linear.app/acme/issue/PLO-637/app-attest",
      },
      kind: "linear_ticket",
      url: null,
    });
  });

  it("sends another workspace, or none, to the browser without reading", async () => {
    const read = vi.fn(async () => detail({}));
    const other = classifyIssueUrl("https://linear.app/other/issue/PLO-637")!;
    expect((await routeIssueLink(other, ctx({ read }))).issue).toBeNull();
    expect((await routeIssueLink(ticket, ctx({ read, workspace: null }))).issue).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("sends every PR to the browser", async () => {
    const read = vi.fn(async () => detail({}));
    const pr = classifyIssueUrl("https://github.com/acme/app/pull/3")!;
    expect(await routeIssueLink(pr, ctx({ read }))).toEqual({ issue: null, kind: "github_pr", url: null });
    expect(read).not.toHaveBeenCalled();
  });

  it("sends a ticket it cannot read, or not in time, to the browser", async () => {
    const gone = await routeIssueLink(ticket, ctx({ read: () => Promise.reject(new Error("gone")) }));
    expect(gone).toEqual({ issue: null, kind: "linear_ticket", url: null });
    const slow = () => new Promise<IssueDetail>((resolve) => setTimeout(() => resolve(detail({})), 200));
    expect((await routeIssueLink(ticket, ctx({ read: slow, timeoutMs: 10 }))).issue).toBeNull();
  });

  it("opens a GitHub issue in an attached repo, matched without case, read under the repo's own spelling", async () => {
    const read = vi.fn(async (identifier: string) =>
      detail({ tracker: "github", identifier, url: "https://github.com/Acme/App/issues/12" }),
    );
    expect((await routeIssueLink(issue, ctx({ read }))).issue?.identifier).toBe("Acme/App#12");
    expect(read).toHaveBeenCalledWith("Acme/App#12");
  });

  it("sends a GitHub issue elsewhere, or with GitHub off, to the browser", async () => {
    expect((await routeIssueLink(issue, ctx({ attachedRepos: async () => ["acme/other"] }))).issue).toBeNull();
    expect((await routeIssueLink(issue, ctx({ githubConnected: false }))).issue).toBeNull();
  });

  it("sends an issue URL that is really a PR to the browser, as a PR, at its own URL", async () => {
    const read = async () => detail({ tracker: "github", identifier: "acme/app#12", url: "https://github.com/acme/app/pull/12" });
    expect(await routeIssueLink(issue, ctx({ read }))).toEqual({
      issue: null,
      kind: "github_pr",
      url: "https://github.com/acme/app/pull/12",
    });
  });
});
