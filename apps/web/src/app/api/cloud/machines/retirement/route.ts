import { botReservedRetirementRoute, botRetireReservedRoute, botRetirementSupportRoute, botTaskRetirementRoute } from "@/lib/cloud/routes";

export const runtime = "nodejs";

export const POST = botTaskRetirementRoute;
export const PUT = botReservedRetirementRoute;
export const DELETE = botRetireReservedRoute;
export const PATCH = botRetirementSupportRoute;
