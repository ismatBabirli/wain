import { boatRoute, removeBoatRoute, saveBoatKeyRoute } from "@/lib/cloud/routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = boatRoute;

export const PUT = saveBoatKeyRoute;

export const DELETE = removeBoatRoute;
