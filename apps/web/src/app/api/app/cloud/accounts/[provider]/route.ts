import { removeKeyRoute, saveKeyRoute, setWayRoute } from "@/lib/cloud/routes";

export const runtime = "nodejs";

export const PUT = saveKeyRoute;

export const PATCH = setWayRoute;

export const DELETE = removeKeyRoute;
