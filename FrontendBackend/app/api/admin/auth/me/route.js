import { currentIdentity } from "../../../../../lib/inventory-server.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const admin = await currentIdentity();
  if (!admin || admin.role !== "SUPER_ADMIN") return Response.json({ success: false, error: "Unauthorized" }, { status: 401 });
  return Response.json({ success: true, admin });
}
