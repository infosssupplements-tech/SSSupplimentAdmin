import { handleAdminApi } from "../../../../lib/admin-api.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function route(request, context) {
  const { path = [] } = await context.params;
  return handleAdminApi(request, path);
}

export const GET = route;
export const POST = route;
export const PUT = route;
export const PATCH = route;
export const DELETE = route;
