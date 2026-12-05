import { buildRoute, cancelBuildRoute } from "@/lib/cloud/routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = buildRoute;
export const DELETE = cancelBuildRoute;
