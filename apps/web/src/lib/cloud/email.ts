/// Wain Cloud's billing emails (#255) as drawn in "Wain — Design System" ›
/// Desktop › "Emails": a white card on light gray, the W mark, the words, an
/// Open Billing button for those who can act, and why the reader got it.
/// Tables and inline styles, since Outlook and Gmail drop most other CSS,
/// and `mso` fixes for Outlook on Windows, which ignores max-width and a
/// link's padding; light only, since the board draws no dark one.

/// A paragraph, or a list of bullets.
export type Block = string | string[];

export type Mail = { subject: string; text: string; html: string };

const BG = "#F3F3F3";
const INK = "#1B1B1B";
const MUTED = "#696969";
const FONT = `Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif`;

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const P = `margin:0;font-family:${FONT};font-size:15px;line-height:24px;color:${INK};`;

function block(b: Block, first: boolean): string {
  const top = first ? 0 : 14;
  if (typeof b === "string") return `<p style="${P}padding-top:${top}px;">${esc(b)}</p>`;
  const rows = b
    .map(
      (item, i) =>
        `<tr><td valign="top" style="padding:${i ? 4 : 0}px 10px 0 4px;font-family:${FONT};font-size:15px;line-height:24px;color:${MUTED};">&bull;</td>` +
        `<td valign="top" style="padding-top:${i ? 4 : 0}px;font-family:${FONT};font-size:15px;line-height:24px;color:${INK};">${esc(item)}</td></tr>`,
    )
    .join("");
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:${top}px;">${rows}</table>`;
}

/// One email, as text and as HTML from the same words. `button` is Open
/// Billing, for a reader who manages the org.
export function cloudMail({ subject, blocks, button, footer }: { subject: string; blocks: Block[]; button?: { label: string; url: string }; footer: string }): Mail {
  const text =
    [...blocks.map((b) => (typeof b === "string" ? b : b.map((i) => `- ${i}`).join("\n"))), ...(button ? [`${button.label}: ${button.url}`] : []), footer].join("\n\n") +
    "\n";
  const preview = typeof blocks[0] === "string" ? blocks[0] : subject;
  const cta = button
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:18px;"><tr><td style="background:#1C1C1C;border-radius:8px;mso-padding-alt:10px 18px;">` +
      `<a href="${esc(button.url)}" style="display:inline-block;padding:10px 18px;font-family:${FONT};font-size:13px;line-height:18px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:8px;">${esc(button.label)}</a>` +
      `</td></tr></table>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(subject)}</title>
<style>
@media (max-width: 480px) { .wain-card { padding: 28px 24px !important; } }
</style>
</head>
<body style="margin:0;padding:0;background:${BG};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:${BG};">${esc(preview)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${BG};">
<tr><td align="center" style="padding:24px 12px;">
<!--[if mso]><table role="presentation" width="592" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:592px;">
<tr><td class="wain-card" style="background:#FFFFFF;border:1px solid #E5E5E5;border-radius:10px;padding:36px 40px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="32" height="32" align="center" valign="middle" style="width:32px;height:32px;background:#1C1C1C;border-radius:8px;font-family:${FONT};font-size:17px;line-height:20px;font-weight:700;color:#FFFFFF;">W</td></tr></table>
<div style="padding-top:18px;">${blocks.map((b, i) => block(b, i === 0)).join("")}</div>
${cta}
</td></tr>
<tr><td style="padding:16px 8px 0;font-family:${FONT};font-size:12px;line-height:16px;color:${MUTED};">${esc(footer)}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>
`;
  return { subject, text, html };
}
