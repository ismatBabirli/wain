import { describe, expect, it } from "vitest";

import { connectsVia, groupByOrg, maskAddress, orgsOf, reasonOf, sameHost, serverCards, shows, tailnetOnly } from "@/lib/serverOrgs";

const personal = { id: "o1", name: "Personal", slug: "personal" };
const acme = { id: "o2", name: "Acme Labs", slug: "acme" };
const zed = { id: "o3", name: "Zed", slug: "zed" };

describe("orgsOf", () => {
  it("puts This Mac's org first, the rest by name, each once", () => {
    expect(orgsOf([zed, acme, null, personal, acme], "o3").map((o) => o.name)).toEqual(["Zed", "Acme Labs", "Personal"]);
    expect(orgsOf([zed, personal, acme]).map((o) => o.name)).toEqual(["Acme Labs", "Personal", "Zed"]);
  });
});

describe("groupByOrg", () => {
  const items = [
    { id: "mac", org: personal },
    { id: "nas", org: null },
    { id: "sandbox", org: acme },
    { id: "vps", org: personal },
  ];
  const groups = groupByOrg(items, (i) => i.org, orgsOf(items.map((i) => i.org), "o1"));

  it("draws a card per org, then No organization, keeping the list's order inside each", () => {
    expect(groups.map((g) => [g.org?.name ?? null, g.items.map((i) => i.id)])).toEqual([
      ["Personal", ["mac", "vps"]],
      ["Acme Labs", ["sandbox"]],
      [null, ["nas"]],
    ]);
  });

  it("filters to one org, or to the unlinked", () => {
    expect(groups.filter((g) => shows("o2", g)).map((g) => g.org?.name)).toEqual(["Acme Labs"]);
    expect(groups.filter((g) => shows("none", g)).map((g) => g.org)).toEqual([null]);
    expect(groups.filter((g) => shows("all", g))).toHaveLength(3);
  });

  it("draws no card for an org nothing is in", () => {
    expect(groupByOrg([{ org: null }], (i) => i.org, [personal]).map((g) => g.org)).toEqual([null]);
  });
});

describe("maskAddress", () => {
  it("keeps the scheme and user and four characters of the host", () => {
    expect(maskAddress("ssh root@203.0.113.7")).toBe("root@203.••••");
    expect(maskAddress("ssh -p 2222 deploy@box.example.com")).toBe("deploy@box.••••");
    expect(maskAddress("wss://m7q2xk.relay.wainhq.com")).toBe("wss://m7q2••••");
    expect(maskAddress("ws://127.0.0.1:7317/")).toBe("ws://127.••••");
    expect(maskAddress("hetzner")).toBe("hetz••••");
  });
});

describe("sameHost", () => {
  it("matches a server's saved address to its own relay address, whatever the scheme", () => {
    expect(sameHost("wss://m7q2xk.relay.wainhq.com", "wss://m7q2xk.relay.wainhq.com/")).toBe(true);
    expect(sameHost("https://m7q2xk.relay.wainhq.com", "wss://M7Q2XK.relay.wainhq.com")).toBe(true);
    expect(sameHost("ws://127.0.0.1:7411", "wss://m7q2xk.relay.wainhq.com")).toBe(false);
    expect(sameHost("", "")).toBe(false);
  });
});

describe("reasonOf", () => {
  it("says a failed connect in two words and masks any address in the rest", () => {
    expect(reasonOf("could not reach ws://127.0.0.1:7413: IO error: Connection refused (os error 111)")).toBe("Not reachable");
    expect(reasonOf("The token for wss://m7q2xk.relay.wainhq.com was refused")).toBe("The token for wss://m7q2•••• was refused");
    expect(reasonOf("connection lost")).toBe("connection lost");
  });
});

describe("connectsVia", () => {
  it("says the route and the masked address, and never the whole of it", () => {
    expect(connectsVia({ ssh: "ssh root@203.0.113.7", url: "", kind: "linux" })).toEqual({ route: "SSH", address: "root@203.••••" });
    expect(connectsVia({ ssh: null, url: "wss://m7q2xk.relay.wainhq.com", kind: "mac" })).toEqual({ route: "Relay", address: "wss://m7q2••••" });
    expect(connectsVia({ ssh: null, url: "ws://10.0.0.4:7317", kind: "linux" })).toEqual({ route: "Address", address: "ws://10.0••••" });
    expect(connectsVia({ ssh: "ssh wain-sandbox", url: "", kind: "boat" })).toEqual({ route: "Boat sandbox", address: null });
  });
});

describe("serverCards", () => {
  const items = [
    { id: "mac", org: null as typeof personal | null },
    { id: "vps", org: null as typeof personal | null },
  ];

  it("draws one plain card, unheaded and unfiltered, until a server is linked to an org", () => {
    const page = serverCards(items, (i) => i.org, orgsOf(items.map((i) => i.org)), "o1");
    expect(page.headed).toBe(false);
    expect(page.groups.map((g) => [g.org, g.items.map((i) => i.id)])).toEqual([[null, ["mac", "vps"]]]);
  });

  it("draws no card with no servers", () => {
    expect(serverCards([], () => null, [], "all")).toEqual({ headed: false, groups: [] });
  });

  it("heads a card per org, No organization included, once one server is linked", () => {
    const linked = [{ id: "mac", org: acme }, ...items.slice(1)];
    const page = serverCards(linked, (i) => i.org, orgsOf(linked.map((i) => i.org)), "all");
    expect(page.headed).toBe(true);
    expect(page.groups.map((g) => [g.org?.name ?? null, g.items.map((i) => i.id)])).toEqual([
      ["Acme Labs", ["mac"]],
      [null, ["vps"]],
    ]);
    expect(serverCards(linked, (i) => i.org, [acme], "none").groups.map((g) => g.org)).toEqual([null]);
  });
});

describe("tailnetOnly", () => {
  it("knows a tailnet address by its host alone", () => {
    expect(tailnetOnly("wss://box.tail1a2b.ts.net")).toBe(true);
    expect(tailnetOnly("https://box.tail1a2b.ts.net:443/")).toBe(true);
    expect(tailnetOnly("wss://a.relay.wainhq.com")).toBe(false);
    expect(tailnetOnly("wss://ts.net.example.com")).toBe(false);
    expect(tailnetOnly(null)).toBe(false);
  });
});
