import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lh-narration-"));
process.env.LH_DATA_DIR = path.join(tmp, "data");
const { narrationToMarkdown, parseNarration } = await import("../src/core/narration.ts");
const { NARRATION_MAX_CHARS, NarrationUnavailable, narrationPost } = await import("../src/server/narration.ts");
const { composeInstructions, createProberAgent, createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { stores } = await import("../src/server/stores.ts");
const { PUT: putNarrator } = await import("../app/api/chats/[id]/narrator/route.ts");
const { PATHS } = await import("../config.ts");
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const LECTURE = `@say
Erster Gedanke.
@board mittel
$$\\bar x=\\frac{\\mark{summe}{a+b}}{n}$$
@say focus=mittel.summe,extra
Zweiter Gedanke.
Noch ein Satz.
@board extra
<svg viewBox="0 0 360 100"><text x="12" y="20">A</text></svg>
@say focus=extra
Dritter.`;

test("a lecture reads as passages and boards in speaking order", () => {
	const narration = parseNarration(LECTURE)!;
	assert.deepEqual(narration.says.map((say) => say.text), ["Erster Gedanke.", "Zweiter Gedanke.\nNoch ein Satz.", "Dritter."]);
	assert.deepEqual(narration.says[1]!.focus, [{ board: "mittel", part: "summe" }, { board: "extra" }]);
	assert.deepEqual(narration.boards.map(({ id, from }) => [id, from]), [["mittel", 1], ["extra", 2]]);
	assert.equal(narration.intro, "");
});

test("ordinary prose is no lecture", () => {
	assert.equal(parseNarration("Schreib an a@say.de\nund @boardroom."), null);
	assert.equal(narrationToMarkdown("Plain $x$ prose."), "Plain $x$ prose.");
});

test("while streaming, only finished passages are spoken, and they never change", () => {
	const seen: string[] = [];
	for (let length = 1; length <= LECTURE.length; length++) {
		const says = parseNarration(LECTURE.slice(0, length), true)?.says.map((say) => say.text) ?? [];
		assert.deepEqual(says.slice(0, seen.length), seen);
		seen.push(...says.slice(seen.length));
	}
	assert.deepEqual(seen, ["Erster Gedanke.", "Zweiter Gedanke.\nNoch ein Satz."]);
});

test("names that are not plain identifiers are dropped", () => {
	const narration = parseNarration("@board a\"b\nx\n@say focus=a\"b,ok.te il,gut.x\nHallo.")!;
	assert.deepEqual(narration.boards, []);
	assert.deepEqual(narration.says[0]!.focus, [{ board: "gut", part: "x" }]);
});

test("exports carry the lecture without its markers", () => {
	const markdown = narrationToMarkdown(LECTURE);
	assert.doesNotMatch(markdown, /@say|@board|\\mark|<svg/);
	assert.match(markdown, /Erster Gedanke\.\n\n\$\$\\bar x=\\frac\{\{a\+b\}\}\{n\}\$\$\n\nZweiter/);
});

const post = (body: unknown, speech?: (text: string) => Promise<Buffer>) =>
	narrationPost(new Request("http://localhost/api/narration", { method: "POST", body: JSON.stringify(body) }), speech);

test("a passage is generated once, then served from disk", async () => {
	let calls = 0;
	const speech = async (text: string) => { calls++; await new Promise((resolve) => setTimeout(resolve, 5)); return Buffer.from(`RIFF${text}`); };
	const both = await Promise.all([post({ text: "Hallo." }, speech), post({ text: " Hallo. " }, speech)]);
	for (const response of both) assert.equal(await response.text(), "RIFFHallo.");
	assert.equal(both[0]!.headers.get("content-type"), "audio/wav");
	assert.equal(await (await post({ text: "Hallo." }, speech)).text(), "RIFFHallo.");
	assert.equal(calls, 1);
	assert.equal(fs.readdirSync(PATHS.narration).length, 1);
});

test("failures are reported without provider details and are not cached", async () => {
	assert.equal((await post({ text: "" })).status, 400);
	assert.equal((await post({ text: "x".repeat(NARRATION_MAX_CHARS + 1) })).status, 400);
	const failed = await post({ text: "Fehler." }, async () => { throw new Error("secret detail"); });
	assert.equal(failed.status, 502);
	assert.doesNotMatch(await failed.text(), /secret/);
	assert.equal((await post({ text: "Fehler." }, async () => Buffer.from("nope"))).status, 502);
	const login = await post({ text: "Fehler." }, async () => { throw new NarrationUnavailable("Login needed"); });
	assert.equal(login.status, 503);
	assert.equal((await post({ text: "Fehler." }, async () => Buffer.from("RIFF"))).status, 200);
});

test("the switch is stored per session and leaves the model settings alone", async () => {
	const chat = stores.chatStore.createChat("Narrator");
	stores.chatStore.saveSettings(chat.id, { thinkingLevel: "high" });
	const put = (body: unknown, id = chat.id) => putNarrator(new Request("http://localhost", { method: "PUT", body: JSON.stringify(body) }), { params: Promise.resolve({ id }) });
	assert.equal((await put({ enabled: true })).status, 200);
	assert.equal(stores.chatStore.getChat(chat.id)?.narrator, true);
	assert.deepEqual(stores.chatStore.getChat(chat.id)?.settings, { thinkingLevel: "high" });
	assert.equal((await put({ enabled: false })).status, 200);
	assert.equal(stores.chatStore.getChat(chat.id)?.narrator, undefined);
	assert.equal((await put({ enabled: "yes" })).status, 400);
	assert.equal((await put({ enabled: true }, "chat_missing")).status, 404);
});

test("only the teacher of a narrated session gets the lecture format", () => {
	const engine = { model: { provider: "test", id: "test", api: "test" }, streamFn: () => { throw new Error("unused"); }, level: "off" } as never;
	const prompt = (agent: { state: { systemPrompt?: string } }) => agent.state.systemPrompt ?? "";
	const plain = createTeacherAgent(undefined, { engine, tools: {} });
	const narrated = createTeacherAgent(undefined, { engine, tools: {}, narrator: true });
	assert.equal(prompt(plain), composeInstructions("teacher"));
	assert.ok(prompt(narrated).startsWith(prompt(plain)));
	assert.match(prompt(narrated), /@say focus=/);
	assert.doesNotMatch(prompt(createProberAgent({} as never, { engine, narrator: true })), /@say/);
	// The prompt's own example has to be readable by the parser.
	const example = prompt(narrated).slice(prompt(narrated).lastIndexOf("Example (a different topic):"));
	assert.equal(parseNarration(example)!.says[1]!.focus[0]!.part, "summe");
});
