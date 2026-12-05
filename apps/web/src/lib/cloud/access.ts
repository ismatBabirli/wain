/// Whether Wain Cloud is open to the account with this email (#287): every
/// account while `WAIN_CLOUD_ACCOUNTS` is unset, otherwise only the emails it
/// lists, comma separated, matched without case. Set but blank, it opens Cloud
/// to nobody, so an emptied value never reads as everyone. Every wrapper of a
/// route a signed-in user calls asks this and answers a no with Cloud's own
/// 404, as if Cloud weren't set up here; machines', cron's and Dodo's routes
/// don't ask. Read per request, like the rest of Cloud's env.
export function cloudOpenTo(email: string, listed = process.env.WAIN_CLOUD_ACCOUNTS): boolean {
  if (listed === undefined) return true;
  const want = email.trim().toLowerCase();
  return want !== "" && listed.split(",").some((e) => e.trim().toLowerCase() === want);
}
