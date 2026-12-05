import assert from "node:assert/strict";
import { test } from "node:test";

import { cloudMail } from "../src/lib/cloud/email.ts";

/// Wain Cloud's billing emails (#255): one set of words, as text and as HTML.

const mail = cloudMail({
  subject: "Tom & Jerry's Cloud tasks will be deleted on 31 Jan",
  blocks: ["On 31 Jan we'll delete what <Tom & Jerry> still has:", ["3 saved Cloud tasks", "1 bot"], "Anything not pushed is lost."],
  button: { label: "Open Billing", url: "https://wainhq.com/app/tom?x=1&y=2" },
  footer: "You get this because you manage Tom & Jerry's Cloud billing.",
});

test("the text carries every block, the list as dashes, the button as its link, then the footer", () => {
  assert.equal(
    mail.text,
    [
      "On 31 Jan we'll delete what <Tom & Jerry> still has:",
      "- 3 saved Cloud tasks\n- 1 bot",
      "Anything not pushed is lost.",
      "Open Billing: https://wainhq.com/app/tom?x=1&y=2",
      "You get this because you manage Tom & Jerry's Cloud billing.\n",
    ].join("\n\n"),
  );
});

test("the HTML escapes every value and draws the button and the bullets", () => {
  assert.ok(!mail.html.includes("<Tom"), "an org name is never markup");
  assert.match(mail.html, /&lt;Tom &amp; Jerry&gt; still has:/);
  assert.match(mail.html, /<title>Tom &amp; Jerry&#39;s Cloud tasks/);
  assert.match(mail.html, /<a href="https:\/\/wainhq\.com\/app\/tom\?x=1&amp;y=2"[^>]*>Open Billing<\/a>/);
  assert.equal(mail.html.match(/&bull;/g).length, 2);
  assert.match(mail.html, /You get this because you manage Tom &amp; Jerry&#39;s Cloud billing\./);
  assert.match(mail.html, /<meta name="color-scheme" content="light">/);
});

test("a member's email has no button", () => {
  const plain = cloudMail({ subject: "s", blocks: ["Ask an admin."], footer: "f" });
  assert.equal(plain.text, "Ask an admin.\n\nf\n");
  assert.ok(!plain.html.includes("<a "));
});
