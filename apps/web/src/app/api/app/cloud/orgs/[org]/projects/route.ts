import { addProjectRoute, projectsRoute } from "@/lib/cloud/routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = projectsRoute;
export const POST = addProjectRoute;
