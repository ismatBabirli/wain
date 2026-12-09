import { reservedRetirementRoute, retireReservedRoute, retirementRoute, retirementSupportRoute } from "@/lib/cloud/routes";

export const runtime = "nodejs";

export const POST = retirementRoute;
export const PUT = reservedRetirementRoute;
export const DELETE = retireReservedRoute;
export const PATCH = retirementSupportRoute;
