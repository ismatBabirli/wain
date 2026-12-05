import { deleteRoute, resizeRoute } from "@/lib/cloud/routes";

export const runtime = "nodejs";

export const DELETE = deleteRoute;
export const PATCH = resizeRoute;
