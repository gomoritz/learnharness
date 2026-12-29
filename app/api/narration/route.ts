import { narrationPost } from "@/src/server";

export const dynamic = "force-dynamic";

/** One spoken passage of the narrator as a WAV clip. */
export async function POST(request: Request) {
	return narrationPost(request);
}
