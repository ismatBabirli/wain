import { notFound } from "next/navigation";
import { cloudOpenTo } from "@/lib/cloud/access";
import { loadOrg } from "@/lib/session";

/// Billing, its terms step and its return page: not found where Wain Cloud
/// isn't open to the reader, as its routes answer.
export default async function BillingLayout({ children, params }: { children: React.ReactNode; params: Promise<{ slug: string }> }) {
  const { session } = await loadOrg((await params).slug);
  if (!cloudOpenTo(session.user.email)) notFound();
  return children;
}
