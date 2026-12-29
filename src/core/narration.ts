/**
 * The narrator's lecture format. With the narrator on, the teacher writes its
 * prose as spoken passages (`@say`) and board blocks (`@board <id>`). The text
 * is stored unchanged in the native message; this module only reads it.
 * The authoring rules live in src/agent/prompts/narrator/00-lecture.md.
 */

/** What a spoken passage points at: a board block, optionally one marked part. */
export interface NarrationFocus {
	board: string;
	part?: string;
}

export interface NarrationSay {
	text: string;
	focus: NarrationFocus[];
}

export interface NarrationBoard {
	id: string;
	source: string;
	/** Index of the spoken passage the block appears with. */
	from: number;
}

export interface Narration {
	/** Ordinary prose written before the first marker. */
	intro: string;
	says: NarrationSay[];
	boards: NarrationBoard[];
}

const MARKER = /^@(say|board)\b[ \t]*([^\n]*)(?:\n|$)/gm;
const NAME = /^[\w-]+$/;

function parseFocus(head: string): NarrationFocus[] {
	const value = /(?:^|\s)fo[ck]us=(\S.*)$/.exec(head)?.[1] ?? "";
	return value.split(",").flatMap((entry) => {
		const [board, part, ...rest] = entry.trim().split(".");
		if (!board || !NAME.test(board) || rest.length || (part !== undefined && !NAME.test(part))) return [];
		return [part ? { board, part } : { board }];
	});
}

/**
 * Read a lecture, or null for ordinary prose. While the text still streams,
 * the last block can grow, so an unfinished spoken passage is held back:
 * a clip is generated from its complete text only.
 */
export function parseNarration(text: string, streaming = false): Narration | null {
	const marks = [...text.matchAll(MARKER)];
	if (!marks.length) return null;
	const says: NarrationSay[] = [];
	const boards: NarrationBoard[] = [];
	for (const [index, mark] of marks.entries()) {
		const next = marks[index + 1];
		const body = text.slice(mark.index + mark[0].length, next?.index).trim();
		const head = mark[2]!.trim();
		if (mark[1] === "say") {
			if (body && (next || !streaming)) says.push({ text: body, focus: parseFocus(head) });
		} else {
			const id = head.split(/\s/)[0]!;
			if (body && NAME.test(id)) boards.push({ id, source: body, from: says.length });
		}
	}
	return { intro: text.slice(0, marks[0]!.index).trim(), says, boards };
}

/** The lecture as plain Markdown for exports: no markers, no drawing source. */
export function narrationToMarkdown(text: string): string {
	const narration = parseNarration(text);
	if (!narration) return text;
	const out = narration.intro ? [narration.intro] : [];
	const boardsFrom = (index: number) => narration.boards.filter((board) => board.from === index)
		.map((board) => board.source.startsWith("<svg") ? "*(Sketch)*" : unmarkBoard(board.source));
	narration.says.forEach((say, index) => out.push(...boardsFrom(index), say.text));
	out.push(...boardsFrom(narration.says.length));
	return out.join("\n\n");
}

function unmarkBoard(source: string): string {
	return source.replace(/<<[\w-]+:([\s\S]*?)>>/g, "$1").replace(/\\mark\{[\w-]+\}/g, "");
}
