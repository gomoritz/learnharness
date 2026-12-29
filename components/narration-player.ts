/**
 * The narrator's playback, outside React: one audio element, one queue of
 * lectures. The chat feeds it the lectures of its transcript; new ones play in
 * order while their text is still being written.
 */
import type { NarrationSay } from "@/src/core";

/** A lecture as the player sees it. */
export interface Lecture {
	/** Stable identity: its place in the transcript, or a question's explanation. */
	key: string;
	says: readonly NarrationSay[];
	/** Its text is complete: no further passage follows. */
	complete: boolean;
	/** Prepare the clips, but wait (an explanation before its answer). */
	held?: boolean;
}

export type NarratorStatus = "idle" | "waiting" | "playing" | "paused" | "blocked" | "failed";

export interface NarratorSnapshot {
	status: NarratorStatus;
	/** The lecture on air and its current passage. */
	key: string | null;
	index: number;
	/** Lectures that have not started: the transcript keeps them back. */
	queued: readonly string[];
	tempo: number;
	error: string | null;
}

/** The part of HTMLAudioElement the player uses; tests pass a fake. */
export interface NarratorAudio {
	src: string;
	loop: boolean;
	paused: boolean;
	currentTime: number;
	playbackRate: number;
	defaultPlaybackRate: number;
	onended: ((event: Event) => unknown) | null;
	onerror: unknown;
	play(): Promise<void>;
	pause(): void;
}

export const NARRATOR_TEMPOS = [1, 1.25, 1.5, 0.85] as const;
/** The voice reads a little slowly; "1×" is this rate. */
const BASE_RATE = 1.08;
const GAP_MS = 180;
/** Back restarts the passage, unless it has only just begun. */
const RESTART_AFTER_S = 2;
/** How long silence may bridge a tap and the turn it starts. */
const ARM_MS = 15_000;

export const EMPTY_NARRATOR: NarratorSnapshot = { status: "idle", key: null, index: 0, queued: [], tempo: 1, error: null };

export interface NarratorPlayerOptions {
	audio: NarratorAudio;
	/** The clip of one passage as a playable URL. */
	loadClip: (text: string) => Promise<string>;
	/** A short silent clip. */
	silence: string;
	tempo?: number;
}

export class NarratorPlayer {
	private snapshot: NarratorSnapshot;
	private listeners = new Set<() => void>();
	private lectures = new Map<string, Lecture>();
	private known = new Set<string>();
	private clips = new Map<string, Promise<string>>();
	private enabled = false;
	private running = false;
	private silent = false;
	private silenceTake = 0;
	/** A tap may start a turn at any moment; keep the silence until then. */
	private armed = false;
	private seeded = false;
	private inputs = "";
	private timer: ReturnType<typeof setTimeout> | undefined;
	private armTimer: ReturnType<typeof setTimeout> | undefined;
	/** Retires callbacks of a superseded clip. */
	private take = 0;
	private onAir = false;
	private readonly options: NarratorPlayerOptions;

	constructor(options: NarratorPlayerOptions) {
		this.options = options;
		this.snapshot = { ...EMPTY_NARRATOR, tempo: options.tempo ?? 1 };
		options.audio.onended = () => this.ended();
	}

	readonly subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	};
	readonly getSnapshot = (): NarratorSnapshot => this.snapshot;

	private set(change: Partial<NarratorSnapshot>): void {
		this.snapshot = { ...this.snapshot, ...change };
		for (const listener of this.listeners) listener();
	}

	/**
	 * The transcript changed. `inputs` identifies the learner's messages and
	 * answers so far: a new one ends the current lecture, he has moved on.
	 */
	update(state: { enabled: boolean; running: boolean; inputs: string; lectures: readonly Lecture[] }): void {
		const wasEnabled = this.enabled;
		this.enabled = state.enabled;
		this.running = state.running;
		this.lectures = new Map(state.lectures.map((lecture) => [lecture.key, lecture]));
		const first = !this.seeded;
		this.seeded = true;
		if ((!first && state.inputs !== this.inputs) || (wasEnabled && !state.enabled)) this.clear();
		this.inputs = state.inputs;
		for (const lecture of state.lectures) {
			if (lecture.held || this.known.has(lecture.key)) continue;
			this.known.add(lecture.key);
			// What the page opened with is history; it plays on request only.
			if (!first && this.enabled) this.set({ queued: [...this.snapshot.queued, lecture.key] });
		}
		if (this.enabled) for (const lecture of state.lectures) {
			if (lecture.held && !this.known.has(lecture.key)) for (const say of lecture.says) this.prepare(say.text);
		}
		this.advance();
	}

	/** Browsers allow sound only right after a tap or key press. Silence from
	 *  that moment on keeps the element playing until the voice is ready. */
	arm(): void {
		if (!this.enabled || !this.options.audio.paused || !["idle", "waiting"].includes(this.snapshot.status)) return;
		this.playSilence();
		this.armed = true;
		clearTimeout(this.armTimer);
		this.armTimer = setTimeout(() => { this.armed = false; this.advance(); }, ARM_MS);
	}

	toggle(): void {
		const { status } = this.snapshot;
		if (status === "playing" || status === "waiting") {
			// A clip that is still loading starts over; a playing one keeps its position.
			if (status === "waiting") this.stopClip();
			this.silent = false;
			this.options.audio.pause();
			this.set({ status: "paused" });
		} else if (status === "paused" && this.onAir) {
			this.set({ status: "playing" });
			this.start();
		} else if (status !== "idle") {
			this.set({ status: "waiting", error: null });
			this.playSilence(); // within the tap; the clip replaces it
			this.advance();
		}
	}

	/** Play a lecture from one passage on, also an older one. */
	playFrom(key: string, index: number): void {
		if (!this.lectures.has(key)) return;
		this.stopClip();
		this.known.add(key);
		this.set({ key, index, status: "waiting", error: null, queued: this.snapshot.queued.filter((entry) => entry !== key) });
		this.playSilence();
		this.advance();
	}

	step(direction: -1 | 1): void {
		const { key, index } = this.snapshot;
		if (key === null) return;
		if (direction === 1) return this.playFrom(key, index + 1);
		this.playFrom(key, this.onAir && this.options.audio.currentTime > RESTART_AFTER_S ? index : Math.max(0, index - 1));
	}

	setTempo(tempo: number): void {
		this.set({ tempo });
		if (this.onAir) this.applyRate();
	}

	dispose(): void {
		clearTimeout(this.armTimer);
		this.enabled = false;
		this.clear();
		this.listeners.clear();
		this.options.audio.onended = null;
		for (const clip of this.clips.values()) void clip.then((url) => URL.revokeObjectURL(url), () => undefined);
		this.clips.clear();
	}

	private applyRate(): void {
		const { audio } = this.options;
		audio.defaultPlaybackRate = audio.playbackRate = BASE_RATE * this.snapshot.tempo;
	}

	private prepare(text: string): Promise<string> {
		let clip = this.clips.get(text);
		if (!clip) {
			clip = this.options.loadClip(text);
			this.clips.set(text, clip);
			clip.catch(() => { this.clips.delete(text); }); // Retry asks again.
		}
		return clip;
	}

	private stopClip(): void {
		this.take++;
		clearTimeout(this.timer);
		if (this.onAir && !this.silent) this.options.audio.pause();
		this.onAir = false;
	}

	private clear(): void {
		this.stopClip();
		if (!this.enabled) this.stopSilence();
		this.set({ status: "idle", key: null, index: 0, queued: [], error: null });
	}

	private playSilence(): void {
		const { audio, silence } = this.options;
		if (this.silent && !audio.paused) return;
		this.silent = true;
		audio.loop = true;
		audio.src = silence;
		const take = ++this.silenceTake;
		audio.play().catch(() => { if (take === this.silenceTake) this.silent = false; });
	}

	private stopSilence(): void {
		if (!this.silent) return;
		this.silent = false;
		this.options.audio.pause();
	}

	private ended(): void {
		if (!this.onAir) return;
		this.onAir = false;
		this.set({ index: this.snapshot.index + 1, status: "waiting" });
		this.timer = setTimeout(() => this.advance(), GAP_MS);
	}

	/** Move to the next thing to say, if it is ready. True when a clip is on its way. */
	private advance(): boolean {
		if (["paused", "blocked", "failed"].includes(this.snapshot.status)) return false;
		this.prepareNext();
		if (this.onAir) return true;
		if (this.snapshot.key !== null) {
			const lecture = this.lectures.get(this.snapshot.key);
			// A replayed turn is missing for a moment: wait for it to come back.
			if (lecture ? lecture.complete && this.snapshot.index >= lecture.says.length : !this.running) this.set({ key: null, index: 0, status: "idle" });
		}
		if (this.snapshot.key === null && this.snapshot.queued.length) {
			const [key, ...queued] = this.snapshot.queued;
			this.set({ key: key!, index: 0, queued, status: "waiting" });
			return this.advance();
		}
		const say = this.snapshot.key === null ? undefined : this.lectures.get(this.snapshot.key)?.says[this.snapshot.index];
		if (say) {
			this.play(say.text);
			return true;
		}
		// Between two lectures of a running turn silence keeps the sound allowed.
		if (!this.running && this.snapshot.key === null) { if (!this.armed) this.stopSilence(); }
		else if (this.enabled && this.options.audio.paused) this.playSilence();
		return false;
	}

	/** Load ahead everything that is already written. */
	private prepareNext(): void {
		const { key, index, queued } = this.snapshot;
		const upcoming = [...(key === null ? [] : this.lectures.get(key)?.says.slice(index) ?? []), ...queued.flatMap((entry) => this.lectures.get(entry)?.says ?? [])];
		for (const say of upcoming) void this.prepare(say.text).catch(() => undefined);
	}

	private play(text: string): void {
		const take = ++this.take;
		this.onAir = true;
		this.prepare(text).then((url) => {
			if (take !== this.take) return;
			const { audio } = this.options;
			this.silent = false;
			audio.loop = false;
			audio.src = url;
			this.applyRate();
			this.set({ status: "playing" });
			this.start();
		}, (error: unknown) => {
			if (take !== this.take) return;
			this.onAir = false;
			this.stopSilence();
			this.set({ status: "failed", error: error instanceof Error ? error.message : "Could not load the voice." });
		});
	}

	private start(): void {
		const take = this.take;
		this.options.audio.play().catch((error: unknown) => {
			// Pausing or a newer clip aborts play(); only a refusal needs the learner.
			if (take !== this.take || (error instanceof DOMException && error.name === "AbortError")) return;
			this.onAir = false;
			this.set({ status: "blocked" });
		});
	}
}
