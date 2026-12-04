import { listRoute, startRoute } from "@/lib/cloud/routes";

export const runtime = "nodejs";
// Without it a GET that answers 404 before touching the request is prerendered
// at build, and stays a 404 once Cloud is set up.
export const dynamic = "force-dynamic";

export const GET = listRoute;

export const POST = startRoute;
