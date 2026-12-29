"use client";

import { useContext, useEffect, useRef, useState } from "react";
import { AudioLinesIcon, PauseIcon, PlayIcon, SkipBackIcon, SkipForwardIcon } from "lucide-react";
import { MessageResponse } from "@/components/ai-elements/message";
import { blurAfterPointerClick } from "@/components/focus-hygiene";
import { NarrationBoardBlock } from "@/components/narration-board";
import { TranscriptChevron, transcriptDisclosureTriggerClass } from "@/components/transcript-entry";
import { Hint } from "@/components/ui/hint";
import { NarratorContext, type Narrator } from "@/components/use-narrator";
import { cn } from "@/lib/utils";
import type { Narration } from "@/src/core";

/** Bring what the voice talks about into the free space above the dock. */
function reveal(elements: HTMLElement[]): void {
	const first = elements[0], last = elements.at(-1);
	if (!first || !last) return;
	const dock = document.querySelector("[data-dock-viewport]")?.getBoundingClientRect().top ?? window.innerHeight;
	const top = first.getBoundingClientRect().top, bottom = last.getBoundingClientRect().bottom;
	const margin = 72; // header and breathing space
	if (top >= margin && bottom <= dock - 24) return;
	(bottom - top > dock - margin ? first : last).scrollIntoView({ behavior: "smooth", block: bottom - top > dock - margin ? "start" : "center" });
}

/**
 * A lecture in the transcript: the board, and the spoken text behind a
 * disclosure. While the voice is on this lecture, blocks appear with the
 * passage they belong to and only what it talks about stays lit.
 */
export function NarrationView({ lectureKey, narration }: { lectureKey: string; narration: Narration }) {
	const narrator = useContext(NarratorContext);
	const [open, setOpen] = useState(false);
	const boards = useRef(new Map<string, HTMLDivElement>());
	const { says } = narration;
	const snapshot = narrator?.snapshot;
	const onAir = snapshot?.key === lectureKey;
	const waiting = snapshot?.queued.includes(lectureKey) ?? false;
	const index = onAir ? snapshot.index : 0;
	const following = onAir && snapshot.status !== "paused" && snapshot.status !== "failed";
	const focus = onAir ? says[Math.min(index, says.length - 1)]?.focus ?? [] : [];
	const focused = [...new Set(focus.map((entry) => entry.board))].join(" ");

	useEffect(() => {
		if (following && focused) reveal(focused.split(" ").flatMap((id) => boards.current.get(id) ?? []));
	}, [following, focused, index]);

	if (waiting) return null;
	const visible = narration.boards.filter((board) => !onAir || board.from <= index);
	return (
		<div className="lh-narration" data-testid="narration" data-following={following ? "" : undefined}>
			{narration.intro && <MessageResponse>{narration.intro}</MessageResponse>}
			{visible.map((board, i) => (
				<div
					key={`${board.id}:${i}`}
					ref={(element) => { if (element) boards.current.set(board.id, element); else boards.current.delete(board.id); }}
					data-lit={focus.some((entry) => entry.board === board.id) ? "" : undefined}
					className="lh-narration-block"
				>
					<NarrationBoardBlock source={board.source} parts={focus.flatMap((entry) => entry.board === board.id && entry.part ? [entry.part] : [])} />
				</div>
			))}
			{!onAir && says.length > 0 && (
				<div className="flex items-center gap-4">
					{narrator && <button type="button" data-testid="narration-replay" className={cn(transcriptDisclosureTriggerClass, "w-fit")}
						onClick={(event) => { narrator.playFrom(lectureKey, 0); blurAfterPointerClick(event); }}>
						<PlayIcon aria-hidden className="size-3.5 shrink-0" /> Listen
					</button>}
					<button type="button" aria-expanded={open} data-testid="narration-text" className={cn(transcriptDisclosureTriggerClass, "w-fit")}
						onClick={(event) => { setOpen((value) => !value); blurAfterPointerClick(event); }}>
						Spoken text <TranscriptChevron />
					</button>
				</div>
			)}
			{!onAir && open && <div className="lh-prose mt-2 flex flex-col gap-3">{says.map((say, i) => <p key={i}>{say.text}</p>)}</div>}
		</div>
	);
}

const CONTROL = "flex h-10 min-w-10 items-center justify-center rounded-full px-2 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";

/** Playback controls above the dock, only while there is something to hear. */
export function NarratorControls({ narrator }: { narrator: Narrator }) {
	const { snapshot, error } = narrator;
	if (snapshot.key === null && !error) return null;
	const running = snapshot.status === "playing" || snapshot.status === "waiting";
	const label = snapshot.status === "blocked" ? "Start" : snapshot.status === "failed" ? "Retry" : running ? "Pause" : "Resume";
	return (
		<div className="pointer-events-auto mb-2 flex flex-col items-center gap-1.5" data-testid="narrator-controls">
			{error && <p role="alert" className="max-w-full px-4 text-center text-xs text-destructive">{error}</p>}
			{snapshot.key !== null && <div className="flex items-center gap-1 rounded-full border bg-card p-1 font-ui text-xs shadow-lg">
				<button type="button" className={cn(CONTROL, "tabular-nums")} aria-label={`Speed ${snapshot.tempo}×`} onClick={narrator.cycleTempo}>{snapshot.tempo}×</button>
				<button type="button" className={CONTROL} aria-label="Back" onClick={() => narrator.step(-1)}><SkipBackIcon aria-hidden className="size-4" /></button>
				<button type="button" data-testid="narrator-toggle" onClick={narrator.toggle}
					className="flex h-10 min-w-26 items-center justify-center gap-1.5 rounded-full bg-primary px-4 font-medium text-primary-foreground transition-opacity hover:opacity-90">
					{running ? <PauseIcon aria-hidden className="size-4" /> : <PlayIcon aria-hidden className="size-4" />} {label}
				</button>
				<button type="button" className={CONTROL} aria-label="Next" onClick={() => narrator.step(1)}><SkipForwardIcon aria-hidden className="size-4" /></button>
			</div>}
		</div>
	);
}

/** The session's switch, next to the model control. */
export function NarratorSwitch({ narrator }: { narrator: Narrator }) {
	const { enabled, saving } = narrator;
	return (
		<Hint label={enabled ? "Narrator on: lessons are spoken" : "Narrator off"} side="top">
			<button type="button" role="switch" aria-checked={enabled} aria-label="Narrator" data-testid="narrator-switch" disabled={saving}
				onClick={(event) => { narrator.setEnabled(!enabled); blurAfterPointerClick(event); }}
				className={cn("flex size-7 shrink-0 items-center justify-center rounded-md border shadow-lg transition-colors",
					enabled ? "border-primary bg-primary text-primary-foreground" : "border-border/50 bg-card/50 text-muted-foreground/70 hover:border-border hover:text-muted-foreground")}>
				<AudioLinesIcon aria-hidden className="size-3.5" />
			</button>
		</Hint>
	);
}
