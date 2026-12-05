import { projectRoute, removeProjectRoute, saveProjectRoute } from "@/lib/cloud/routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = projectRoute;
export const PATCH = saveProjectRoute;
export const DELETE = removeProjectRoute;
