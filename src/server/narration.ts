/**
 * The narrator's voice: one spoken passage in, one WAV clip out.
 *
 * Gemini speech on Vertex AI with the machine's Google login (application
 * default credentials); project and billing come from that login. Clips are
 * kept on disk, so listening again never costs a second generation.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { GoogleAuth } from "google-auth-library";
import { PATHS } from "../../config.ts";

// Flash-Lite is cheaper but ignores the language hint: a passage that starts
// with an English term was then spoken entirely with an English accent.
const MODEL = "gemini-3.8-flash-tts";
const VOICE = "Achird";
const LANGUAGE = "de-DE";
export const NARRATION_MAX_CHARS = 1500;
const CACHE_LIMIT_BYTES = 1024 ** 3;
const MAX_PARALLEL = 6;
const TIMEOUT_MS = 45_000;

export type SpeechRequest = (text: string) => Promise<Buffer>;

export class NarrationUnavailable extends Error {}

const auth = new GoogleAuth({ scopes: "https://www.googleapis.com/auth/cloud-platform" });

const googleSpeech: SpeechRequest = async (text) => {
	const client = await auth.getClient().catch(() => {
		throw new NarrationUnavailable("The narrator needs a Google login: run `gcloud auth application-default login` on the server.");
	});
	const project = client.quotaProjectId ?? await auth.getProjectId().catch(() => undefined);
	if (!project) throw new NarrationUnavailable("The Google login has no project: run `gcloud auth application-default set-quota-project <project>` on the server.");
	const { data } = await client.request<{ candidates?: { content?: { parts?: { inlineData?: { data?: string } }[] } }[] }>({
		url: `https://aiplatform.googleapis.com/v1/projects/${project}/locations/global/publishers/google/models/${MODEL}:generateContent`,
		method: "POST",
		timeout: TIMEOUT_MS,
		retryConfig: { retry: 2, httpMethodsToRetry: ["POST"], statusCodesToRetry: [[429, 429], [500, 599]] },
		data: {
			contents: [{ role: "user", parts: [{ text }] }],
			generationConfig: {
				responseModalities: ["AUDIO"],
				speechConfig: { languageCode: LANGUAGE, voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICE } } },
			},
		},
	});
	return Buffer.from(data.candidates?.[0]?.content?.parts?.find((part) => part.inlineData?.data)?.inlineData?.data ?? "", "base64");
};

let active = 0;
const waiting: (() => void)[] = [];
async function limited<T>(run: () => Promise<T>): Promise<T> {
	if (active >= MAX_PARALLEL) await new Promise<void>((resolve) => waiting.push(resolve));
	else active++;
	try { return await run(); }
	finally {
		const next = waiting.shift();
		if (next) next(); // hands its slot over
		else active--;
	}
}

/** Drop the clips that were not played for the longest time once the folder is too big. */
async function pruneClips(): Promise<void> {
	const clips = await Promise.all((await fs.readdir(PATHS.narration)).filter((name) => name.endsWith(".wav")).map(async (name) => {
		const file = path.join(PATHS.narration, name);
		const { size, mtimeMs } = await fs.stat(file);
		return { file, size, mtimeMs };
	}));
	let total = clips.reduce((sum, clip) => sum + clip.size, 0);
	for (const clip of clips.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
		if (total <= CACHE_LIMIT_BYTES) return;
		await fs.rm(clip.file, { force: true });
		total -= clip.size;
	}
}

async function generate(file: string, text: string, speech: SpeechRequest): Promise<Buffer> {
	const clip = await limited(() => speech(text));
	if (clip.subarray(0, 4).toString("latin1") !== "RIFF") throw new Error("Speech generation returned no audio");
	await fs.mkdir(PATHS.narration, { recursive: true });
	const partial = `${file}.${randomUUID()}.tmp`;
	await fs.writeFile(partial, clip);
	await fs.rename(partial, file);
	void pruneClips().catch((error) => console.error("[narration] could not prune clips:", error));
	return clip;
}

const inFlight = new Map<string, Promise<Buffer>>();

/** One clip per text: from disk, from a running generation, or a new one. */
export async function narrationClip(text: string, speech: SpeechRequest = googleSpeech): Promise<Buffer> {
	const key = createHash("sha256").update(JSON.stringify([MODEL, VOICE, LANGUAGE, text])).digest("hex");
	const file = path.join(PATHS.narration, `${key}.wav`);
	try {
		const clip = await fs.readFile(file);
		const now = new Date();
		void fs.utimes(file, now, now).catch(() => undefined);
		return clip;
	} catch { /* not generated yet */ }
	let run = inFlight.get(key);
	if (!run) {
		run = generate(file, text, speech).finally(() => inFlight.delete(key));
		inFlight.set(key, run);
	}
	return run;
}

export async function narrationPost(request: Request, speech?: SpeechRequest): Promise<Response> {
	const body = (await request.json().catch(() => null)) as { text?: unknown } | null;
	const text = typeof body?.text === "string" ? body.text.trim() : "";
	if (!text || text.length > NARRATION_MAX_CHARS) return Response.json({ error: `text must have 1 to ${NARRATION_MAX_CHARS} characters` }, { status: 400 });
	try {
		return new Response(new Uint8Array(await narrationClip(text, speech)), { headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store" } });
	} catch (error) {
		if (error instanceof NarrationUnavailable) return Response.json({ error: error.message }, { status: 503 });
		// Provider errors can carry request details, including the lesson text.
		console.error("[narration] speech generation failed:", (error as { status?: unknown }).status ?? (error instanceof Error ? error.name : "unknown"));
		return Response.json({ error: "Could not generate the voice." }, { status: 502 });
	}
}
