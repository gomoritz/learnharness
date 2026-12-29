import { getChat, stores } from "@/src/server";

/** The session's narrator switch. Takes effect with the next turn; kept apart
 * from the model settings, whose control replaces them as a whole. */
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (!getChat(id)) return Response.json({ error: "Not found" }, { status: 404 });
	const body = (await request.json().catch(() => null)) as { enabled?: unknown } | null;
	if (typeof body?.enabled !== "boolean") return Response.json({ error: "enabled must be a boolean" }, { status: 400 });
	stores.chatStore.saveNarrator(id, body.enabled);
	return Response.json({ enabled: body.enabled });
}
