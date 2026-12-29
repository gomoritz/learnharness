"use client";

import { createContext, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { parseNarration, parseQuizInput, type LhViewMessage, type QuestionAnswerData } from "@/src/core";
import { EMPTY_NARRATOR, NARRATOR_TEMPOS, NarratorPlayer, type Lecture, type NarratorSnapshot } from "./narration-player";

const TEMPO_KEY = "lh:narrator-tempo";

export const explanationLectureKey = (toolCallId: string) => `explanation:${toolCallId}`;

/** A lecture and the text part it was read from. */
export interface TranscriptLecture extends Lecture {
	partId?: string;
}

/** Every lecture of the transcript: the teacher's prose, and the explanation
 *  of each quiz, held back until he has answered it. Prose is known by its
 *  place: a part's id changes when its turn is saved or replayed, but the
 *  transcript only grows. */
export function lecturesOf(messages: readonly LhViewMessage[], activePartId: string | undefined): TranscriptLecture[] {
	const lectures: TranscriptLecture[] = [];
	let place = 0;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const part of message.parts) {
			if (part.type === "text" && part.id && part.text) {
				const streaming = part.id === activePartId;
				const narration = parseNarration(part.text, streaming);
				if (narration) lectures.push({ key: `prose:${place++}`, partId: part.id, says: narration.says, complete: !streaming });
			} else if (part.type === "tool-quiz" && part.toolCallId && (part.state === "input-available" || part.state === "output-available")) {
				const answer = part.state === "output-available" ? part.output as QuestionAnswerData | undefined : undefined;
				if (answer?.dismissed) continue;
				const narration = parseNarration(answer?.explanation ?? parseQuizInput(part.input)?.explanation ?? "");
				if (narration) lectures.push({ key: explanationLectureKey(part.toolCallId), says: narration.says, complete: true, held: !answer });
			}
		}
	}
	return lectures;
}

/** Changes with every message and every answer of the learner. */
export function learnerInputsOf(messages: readonly LhViewMessage[]): string {
	let sent = 0, answered = 0;
	for (const message of messages) {
		if (message.role === "user") { if (message.parts.some((part) => part.type === "text")) sent++; }
		else answered += message.parts.filter((part) => /^tool-(quiz|probe|explain|recall|ask_user_question)$/.test(part.type) && part.state === "output-available").length;
	}
	return `${sent}:${answered}`;
}

async function loadClip(text: string): Promise<string> {
	const response = await fetch("/api/narration", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as { error?: string } | null;
		throw new Error(body?.error ?? "Could not load the voice.");
	}
	return URL.createObjectURL(await response.blob());
}

/** One second of 8-bit silence as a WAV file. */
function silentClip(): string {
	const samples = 8000;
	const view = new DataView(new ArrayBuffer(44 + samples));
	const ascii = (offset: number, text: string) => [...text].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
	ascii(0, "RIFF"); view.setUint32(4, 36 + samples, true); ascii(8, "WAVEfmt ");
	view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
	view.setUint32(24, 8000, true); view.setUint32(28, 8000, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true);
	ascii(36, "data"); view.setUint32(40, samples, true);
	for (let i = 0; i < samples; i++) view.setUint8(44 + i, 128);
	return URL.createObjectURL(new Blob([view.buffer], { type: "audio/wav" }));
}

function savedTempo(): number {
	try {
		const tempo = Number(localStorage.getItem(TEMPO_KEY));
		return NARRATOR_TEMPOS.find((value) => value === tempo) ?? 1;
	} catch { return 1; }
}

export interface Narrator {
	enabled: boolean;
	saving: boolean;
	setEnabled(enabled: boolean): void;
	snapshot: NarratorSnapshot;
	/** The last failed switch, or the voice's own error. */
	error: string | null;
	toggle(): void;
	/** Pause for something else; the returned function resumes, unless he did. */
	hold(): (() => void) | undefined;
	step(direction: -1 | 1): void;
	cycleTempo(): void;
	playFrom(key: string, index: number): void;
	/** Text part id to lecture key. */
	lectureKeys: ReadonlyMap<string, string>;
}

/** What a lecture in the transcript needs to follow the voice. */
export const NarratorContext = createContext<Pick<Narrator, "snapshot" | "playFrom"> | null>(null);

export function useNarrator({ chatId, initialEnabled, messages, activePartId, running }: {
	chatId: string;
	initialEnabled: boolean;
	messages: readonly LhViewMessage[];
	activePartId: string | undefined;
	/** A teacher turn is running, so more may follow. */
	running: boolean;
}): Narrator {
	const [enabled, setEnabledState] = useState(initialEnabled);
	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [player, setPlayer] = useState<NarratorPlayer | null>(null);

	useEffect(() => {
		const silence = silentClip();
		const created = new NarratorPlayer({ audio: document.createElement("audio"), loadClip, silence, tempo: savedTempo() });
		setPlayer(created);
		return () => { created.dispose(); URL.revokeObjectURL(silence); };
	}, []);

	const snapshot = useSyncExternalStore(
		useCallback((listener: () => void) => player?.subscribe(listener) ?? (() => undefined), [player]),
		() => player?.getSnapshot() ?? EMPTY_NARRATOR,
		() => EMPTY_NARRATOR,
	);

	const lectures = useMemo(() => lecturesOf(messages, activePartId), [messages, activePartId]);
	const lectureKeys = useMemo(() => new Map(lectures.flatMap(({ partId, key }) => partId ? [[partId, key] as const] : [])), [lectures]);
	const inputs = useMemo(() => learnerInputsOf(messages), [messages]);
	useEffect(() => { player?.update({ enabled, running, inputs, lectures }); }, [player, enabled, running, inputs, lectures]);

	useEffect(() => {
		if (!player || !enabled) return;
		const arm = () => player.arm();
		window.addEventListener("click", arm, true);
		window.addEventListener("keydown", arm, true);
		return () => { window.removeEventListener("click", arm, true); window.removeEventListener("keydown", arm, true); };
	}, [player, enabled]);

	const setEnabled = useCallback((next: boolean) => {
		setSaving(true);
		setSaveError(null);
		void fetch(`/api/chats/${chatId}/narrator`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: next }) })
			.then((response) => { if (!response.ok) throw new Error(); setEnabledState(next); })
			.catch(() => setSaveError("Could not switch the narrator. Try again."))
			.finally(() => setSaving(false));
	}, [chatId]);

	return {
		enabled, saving, setEnabled, snapshot, lectureKeys, error: saveError ?? snapshot.error,
		toggle: useCallback(() => player?.toggle(), [player]),
		hold: useCallback(() => {
			if (!player || !["playing", "waiting"].includes(player.getSnapshot().status)) return;
			player.toggle();
			return () => { if (player.getSnapshot().status === "paused") player.toggle(); };
		}, [player]),
		step: useCallback((direction: -1 | 1) => player?.step(direction), [player]),
		playFrom: useCallback((key: string, index: number) => player?.playFrom(key, index), [player]),
		cycleTempo: useCallback(() => {
			if (!player) return;
			const tempos: readonly number[] = NARRATOR_TEMPOS;
			const tempo = tempos[(tempos.indexOf(player.getSnapshot().tempo) + 1) % tempos.length]!;
			player.setTempo(tempo);
			try { localStorage.setItem(TEMPO_KEY, String(tempo)); } catch { /* kept for this page only */ }
		}, [player]),
	};
}
