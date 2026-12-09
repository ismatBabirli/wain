import { botRetirementSupportRoute, retireRoute } from "@/lib/cloud/routes";

export const runtime = "nodejs";

export const POST = retireRoute;
export const PATCH = botRetirementSupportRoute;
