import assert from "node:assert/strict";
import { test } from "node:test";
import { NarratorPlayer, type Lecture, type NarratorAudio } from "../components/narration-player.ts";
import { lecturesOf } from "../components/use-narrator.ts";
import type { LhViewMessage } from "../src/core/index.ts";

class FakeAudio implements NarratorAudio {
	src = ""; loop = false; paused = true; currentTime = 0; playbackRate = 1; defaultPlaybackRate = 1;
	onended: ((event: Event) => unknown) | null = null; onerror: unknown = null;
	allowed = true;
	heard: string[] = [];
	async play() {
		if (!this.allowed) throw new DOMException("tap first", "NotAllowedError");
		this.paused = false;
		if (this.src !== "silence") this.heard.push(this.src);
	}
	pause() { this.paused = true; }
	end() { this.paused = true; this.onended?.(new Event("ended")); }
}

const says = (...texts: string[]) => texts.map((text) => ({ text, focus: [] }));
const lecture = (key: string, texts: string[], more: Partial<Lecture> = {}): Lecture => ({ key, says: says(...texts), complete: true, ...more });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const gap = () => new Promise((resolve) => setTimeout(resolve, 220));

function setup(load: (text: string) => Promise<string> = async (text) => text) {
	const audio = new FakeAudio();
	const loaded: string[] = [];
	const player = new NarratorPlayer({ audio, silence: "silence", loadClip: (text) => { loaded.push(text); return load(text); } });
	const update = (lectures: Lecture[], state: { enabled?: boolean; running?: boolean; inputs?: string } = {}) =>
		player.update({ enabled: true, running: false, inputs: "1", lectures, ...state });
	return { audio, loaded, player, update };
}

test("a new lecture plays passage by passage while it is still written", async (t) => {
	const { audio, player, update } = setup();
	t.after(() => player.dispose());
	update([lecture("old", ["Alt."])]);
	update([lecture("old", ["Alt."]), lecture("new", ["Eins."], { complete: false })], { running: true });
	await settle();
	assert.deepEqual(audio.heard, ["Eins."], "history stays silent");
	audio.end();
	await gap();
	assert.equal(player.getSnapshot().status, "waiting");
	assert.equal(audio.src, "silence", "silence bridges the wait");
	update([lecture("old", ["Alt."]), lecture("new", ["Eins.", "Zwei."])]);
	await settle();
	assert.deepEqual(audio.heard, ["Eins.", "Zwei."]);
	audio.end();
	await gap();
	assert.deepEqual([player.getSnapshot().status, player.getSnapshot().key, audio.paused], ["idle", null, true]);
});

test("an explanation is prepared early and played after the answer", async (t) => {
	const { audio, loaded, player, update } = setup();
	t.after(() => player.dispose());
	update([]);
	const lesson = lecture("lesson", ["Lektion.", "Rest."]);
	update([lesson, lecture("why", ["Darum."], { held: true })]);
	await settle();
	assert.deepEqual(loaded.sort(), ["Darum.", "Lektion.", "Rest."]);
	assert.deepEqual(player.getSnapshot().queued, []);
	update([lesson, lecture("why", ["Darum."])], { running: true, inputs: "2" });
	await settle();
	assert.deepEqual(audio.heard, ["Lektion.", "Darum."], "answering ends the lecture");
	update([lesson, lecture("why", ["Darum."]), lecture("next", ["Weiter."])], { running: true, inputs: "2" });
	assert.deepEqual(player.getSnapshot().queued, ["next"]);
	audio.end();
	await gap();
	assert.equal(audio.heard.at(-1), "Weiter.");
	assert.equal(loaded.length, 4, "every clip is loaded once");
});

test("pause keeps the position, also between two passages and while loading", async (t) => {
	let release = (_url: string) => {};
	const { audio, player, update } = setup((text) => text === "Langsam." ? new Promise((resolve) => { release = resolve; }) : Promise.resolve(text));
	t.after(() => player.dispose());
	update([]);
	update([lecture("a", ["Eins.", "Zwei.", "Langsam."])]);
	await settle();
	player.toggle();
	assert.deepEqual([player.getSnapshot().status, audio.paused], ["paused", true]);
	player.toggle();
	await settle();
	assert.deepEqual([player.getSnapshot().status, audio.src], ["playing", "Eins."]);
	audio.end();
	player.toggle();
	await gap();
	assert.deepEqual([player.getSnapshot().status, player.getSnapshot().index], ["paused", 1]);
	player.toggle();
	await settle();
	assert.equal(audio.src, "Zwei.");
	audio.end();
	await gap();
	player.toggle();
	release("Langsam.");
	await settle();
	assert.deepEqual([player.getSnapshot().status, audio.paused], ["paused", true]);
	player.toggle();
	await settle();
	assert.deepEqual([player.getSnapshot().status, audio.src], ["playing", "Langsam."]);
});

test("a tap keeps sound allowed until the voice is ready", async (t) => {
	const { audio, player, update } = setup();
	t.after(() => player.dispose());
	update([]);
	player.arm();
	assert.deepEqual([audio.src, audio.loop, audio.paused], ["silence", true, false]);
	update([]);
	assert.equal(audio.paused, false, "the turn has not started yet");
	update([], { running: true });
	update([lecture("a", ["Eins."])], { running: true });
	await settle();
	assert.deepEqual([audio.src, audio.loop], ["Eins.", false]);
});

test("a refused or failed clip waits for the learner", async (t) => {
	let broken = true;
	const { audio, player, update } = setup(async (text) => { if (text === "Zwei." && broken) throw new Error("no voice"); return text; });
	t.after(() => player.dispose());
	update([]);
	audio.allowed = false;
	update([lecture("a", ["Eins.", "Zwei."])]);
	await settle();
	assert.equal(player.getSnapshot().status, "blocked");
	audio.allowed = true;
	player.toggle();
	await settle();
	assert.equal(player.getSnapshot().status, "playing");
	audio.end();
	await gap();
	assert.deepEqual([player.getSnapshot().status, player.getSnapshot().error], ["failed", "no voice"]);
	broken = false;
	player.toggle();
	await settle();
	assert.deepEqual([player.getSnapshot().status, player.getSnapshot().error, audio.src], ["playing", null, "Zwei."]);
});

test("switched off, nothing plays by itself, but an old lecture can be replayed", async (t) => {
	const { audio, loaded, player, update } = setup();
	t.after(() => player.dispose());
	update([], { enabled: false });
	update([lecture("a", ["Eins.", "Zwei."])], { enabled: false });
	player.arm();
	await settle();
	assert.deepEqual([loaded, audio.src], [[], ""]);
	player.playFrom("a", 1);
	await settle();
	assert.equal(audio.src, "Zwei.");
	player.step(-1);
	await settle();
	assert.equal(audio.src, "Eins.");
	player.setTempo(1.5);
	assert.ok(audio.playbackRate > 1.5);
});

test("saving or replaying a streamed lecture does not start it again", async (t) => {
	const { audio, player, update } = setup();
	t.after(() => player.dispose());
	const reply = (id: string, text: string): LhViewMessage[] => [{ id, role: "assistant", parts: [{ type: "text", id: `${id}-t0`, text }] }];
	const written = "@say\nEins.\n@say\nZwei.\n@say\nDrei.";
	update([]);
	update(lecturesOf(reply("c_live", written), "c_live-t0"), { running: true });
	await settle();
	audio.end();
	// The connection drops between two passages; the replay streams it under a new id.
	update([], { running: true });
	await gap();
	update(lecturesOf(reply("c_replay", "@say\nEins.\n@say"), "c_replay-t0"), { running: true });
	update(lecturesOf(reply("c_replay", written), "c_replay-t0"), { running: true });
	await settle();
	assert.deepEqual(audio.heard, ["Eins.", "Zwei."]);
	// The turn ends while the voice still speaks; the saved message has its own id.
	update(lecturesOf(reply("msg_saved", written), undefined));
	audio.end();
	await gap();
	audio.end();
	await gap();
	assert.deepEqual(audio.heard, ["Eins.", "Zwei.", "Drei."]);
	assert.equal(player.getSnapshot().status, "idle");
});
