import { reservedRetirementRoute, retireReservedRoute, retirementRoute } from "@/lib/cloud/routes";

export const runtime = "nodejs";

export const POST = retirementRoute;
export const PUT = reservedRetirementRoute;
export const DELETE = retireReservedRoute;
