import { useSyncExternalStore } from "react";
import { MAX_UPLOAD_BYTES, UPLOAD_TOO_LARGE_MESSAGE } from "@/lib/upload-limits";

/** The desktop app on its own server attaches original paths. Everywhere else
 * (browser, phone, desktop app on a remote server) files are uploaded. */
export function hasLocalPaths(): boolean {
	return typeof window !== "undefined" && Boolean(window.lh?.getPathForFile);
}

let running = 0;
const listeners = new Set<() => void>();
const track = (change: 1 | -1) => { running += change; for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** True while any upload runs. Composers hold Send back meanwhile, so a
 * message never leaves without the file it was meant to carry. */
export function useUploading(): boolean {
	return useSyncExternalStore(subscribe, () => running > 0, () => false);
}

/** Uploads one after another and returns the server paths. A failed file never
 * discards the others; `error` describes the first failure. */
export async function uploadFiles(files: readonly File[], onProgress: (message: string) => void, signal?: AbortSignal): Promise<{ paths: string[]; error: string }> {
	track(1);
	try { return await uploadEach(files, onProgress, signal); }
	finally { track(-1); }
}

async function uploadEach(files: readonly File[], onProgress: (message: string) => void, signal?: AbortSignal): Promise<{ paths: string[]; error: string }> {
	const paths: string[] = [];
	let error = "";
	for (const [index, file] of files.entries()) {
		if (signal?.aborted) break;
		onProgress(files.length === 1 ? `Uploading ${file.name}…` : `Uploading ${index + 1} of ${files.length}…`);
		try {
			if (file.size > MAX_UPLOAD_BYTES) throw new Error(UPLOAD_TOO_LARGE_MESSAGE);
			const response = await fetch(`/api/uploads?name=${encodeURIComponent(file.name)}`, {
				method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file, signal,
			});
			const result = await response.json().catch(() => null) as { path?: unknown; error?: unknown } | null;
			if (!response.ok || typeof result?.path !== "string") {
				throw new Error(typeof result?.error === "string" ? result.error : "Upload failed. Please try again.");
			}
			paths.push(result.path);
		} catch (cause) {
			const reason = cause instanceof TypeError ? "Could not reach the server." : (cause as Error).message;
			error ||= `${file.name}: ${reason}`;
		}
	}
	return { paths, error };
}
