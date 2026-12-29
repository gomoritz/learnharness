"use client";

import { createElement, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import katex from "katex";
import type { PhrasingContent, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { mathFromMarkdown } from "mdast-util-math";
import { gfmTable } from "micromark-extension-gfm-table";
import { math } from "micromark-extension-math";

/**
 * One block of the narrator's board. Its source is model output and therefore
 * untrusted: Markdown and SVG become React elements from fixed lists, raw HTML
 * and links stay text, and KaTeX may only add the class that marks a part.
 */

// Marked text (`<<name:Text>>`) would parse as an autolink. Private-use
// characters carry it through the Markdown parser instead.
const OPEN = "\uE000", NAME_END = "\uE001", CLOSE = "\uE002";
const MARKED = /<<([\w-]+):([\s\S]*?)>>/g;

const markClass = (name: string) => `lh-mark lh-mark-${name}`;

function Formula({ tex, display }: { tex: string; display: boolean }) {
	const html = useMemo(() => {
		try {
			return katex.renderToString(tex, {
				displayMode: display, output: "html", strict: false,
				trust: (context) => context.command === "\\htmlClass" && /^lh-mark lh-mark-[\w-]+$/.test(context.class ?? ""),
				macros: { "\\mark": "\\htmlClass{lh-mark lh-mark-#1}{#2}" },
			});
		} catch { return null; }
	}, [tex, display]);
	if (html === null) return <code>{tex}</code>;
	return display ? <div dangerouslySetInnerHTML={{ __html: html }} /> : <span dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Inline content. A marked passage can span several nodes, e.g. text and a formula. */
function inline(nodes: readonly PhrasingContent[]): ReactNode[] {
	const root: ReactNode[] = [];
	let marked: { name: string; children: ReactNode[] } | null = null;
	let key = 0;
	const push = (node: ReactNode) => { (marked ? marked.children : root).push(node); };
	const close = () => {
		if (!marked) return;
		root.push(<span key={`m${key++}`} className={markClass(marked.name)}>{marked.children}</span>);
		marked = null;
	};
	for (const node of nodes) {
		switch (node.type) {
			case "text":
				for (const token of node.value.split(new RegExp(`(${OPEN}[\\w-]+${NAME_END}|${CLOSE})`))) {
					if (token === CLOSE) close();
					else if (token.startsWith(OPEN)) { close(); marked = { name: token.slice(1, -1), children: [] }; }
					else if (token) push(token);
				}
				break;
			case "inlineMath": push(<Formula key={key++} tex={node.value} display={false} />); break;
			case "strong": push(<strong key={key++}>{inline(node.children)}</strong>); break;
			case "emphasis": push(<em key={key++}>{inline(node.children)}</em>); break;
			case "inlineCode": push(<code key={key++}>{node.value}</code>); break;
			case "break": push(<br key={key++} />); break;
			default: push("value" in node ? node.value : "children" in node ? <span key={key++}>{inline(node.children)}</span> : null);
		}
	}
	close();
	return root;
}

function block(node: RootContent, key: number): ReactNode {
	switch (node.type) {
		case "paragraph": return <p key={key}>{inline(node.children)}</p>;
		case "heading": return <p key={key} className="lh-board-heading">{inline(node.children)}</p>;
		case "math": return <Formula key={key} tex={node.value} display />;
		case "list": return createElement(node.ordered ? "ol" : "ul", { key }, node.children.map((item, i) => <li key={i}>{item.children.map(block)}</li>));
		case "table": return (
			<table key={key}>
				<tbody>
					{node.children.map((row, i) => <tr key={i}>{row.children.map((cell, j) => createElement(i ? "td" : "th", { key: j }, ...inline(cell.children)))}</tr>)}
				</tbody>
			</table>
		);
		case "code": return <pre key={key}>{node.value}</pre>;
		case "blockquote": return <div key={key}>{node.children.map(block)}</div>;
		default: return "value" in node ? <p key={key}>{node.value}</p> : null;
	}
}

function Markdown({ source }: { source: string }) {
	const nodes = useMemo(() => fromMarkdown(
		// A formula block needs its fences on their own lines.
		source.replace(/^[ \t]*\$\$([\s\S]+?)\$\$[ \t]*$/gm, (_, tex: string) => `\n$$\n${tex.trim()}\n$$\n`)
			.replace(MARKED, (_, name: string, text: string) => `${OPEN}${name}${NAME_END}${text}${CLOSE}`),
		{ extensions: [math(), gfmTable()], mdastExtensions: [mathFromMarkdown(), gfmTableFromMarkdown()] },
	).children, [source]);
	return nodes.map(block);
}

const SVG_ELEMENTS = new Set(["svg", "g", "rect", "circle", "ellipse", "line", "path", "polyline", "polygon", "text", "tspan"]);
/** Allowed attribute → React property. */
const SVG_ATTRIBUTES: Readonly<Record<string, string>> = {
	viewbox: "viewBox", x: "x", y: "y", x1: "x1", y1: "y1", x2: "x2", y2: "y2", cx: "cx", cy: "cy", r: "r", rx: "rx", ry: "ry", dx: "dx", dy: "dy",
	width: "width", height: "height", d: "d", points: "points", transform: "transform", class: "className", fill: "fill", stroke: "stroke", opacity: "opacity",
	"font-size": "fontSize", "font-weight": "fontWeight", "text-anchor": "textAnchor", "dominant-baseline": "dominantBaseline",
	"stroke-width": "strokeWidth", "stroke-dasharray": "strokeDasharray", "stroke-linecap": "strokeLinecap", "stroke-linejoin": "strokeLinejoin",
};

function svgNode(node: Element, key: number): ReactNode {
	const name = node.localName.toLowerCase();
	if (!SVG_ELEMENTS.has(name)) return null;
	const props: Record<string, string | number> = { key };
	for (const { name: attribute, value } of node.attributes) {
		const property = SVG_ATTRIBUTES[attribute.toLowerCase()];
		if (!property || !/^[\w\s.,#%()+-]*$/.test(value) || /url/i.test(value)) continue;
		props[property] = property === "className"
			? value.split(/\s+/).map((entry) => entry.startsWith("t-") ? markClass(entry.slice(2)) : `lh-board-${entry}`).join(" ")
			: value;
	}
	return createElement(name, props, ...[...node.childNodes].map((child, i) =>
		child.nodeType === 3 ? child.textContent : child.nodeType === 1 ? svgNode(child as Element, i) : null));
}

function Sketch({ source }: { source: string }) {
	const [drawing, setDrawing] = useState<ReactNode>(null);
	useEffect(() => {
		// A parsed document is inert: nothing in it loads or runs.
		const svg = new DOMParser().parseFromString(source, "text/html").querySelector("svg");
		setDrawing(svg ? svgNode(svg, 0) : null);
	}, [source]);
	return drawing;
}

/** Formulas wider than the board shrink instead of scrolling out of sight. */
function fitFormulas(board: HTMLElement): void {
	for (const formula of board.querySelectorAll<HTMLElement>(".katex-display > .katex")) {
		formula.style.fontSize = "";
		const content = formula.querySelector<HTMLElement>(".katex-html");
		const available = formula.parentElement!.clientWidth;
		if (content && available > 0 && content.scrollWidth > available) {
			formula.style.fontSize = `${parseFloat(getComputedStyle(formula).fontSize) * available / content.scrollWidth * 0.97}px`;
		}
	}
}

export function NarrationBoardBlock({ source, parts }: {
	source: string;
	/** The marked parts the voice is talking about; empty = the whole block. */
	parts: readonly string[];
}) {
	const ref = useRef<HTMLDivElement>(null);
	const sketch = source.startsWith("<svg");
	const names = parts.join(" ");
	useEffect(() => {
		const board = ref.current;
		if (!board) return;
		const marks = [...board.querySelectorAll(".lh-mark")];
		const wanted = names ? names.split(" ").map((name) => `.lh-mark-${name}`) : [];
		// A focused part lights up with the marks around and inside it.
		const lit = marks.filter((mark) => wanted.some((selector) => mark.closest(selector) ?? mark.querySelector(selector)));
		board.toggleAttribute("data-focused-part", lit.length > 0);
		for (const mark of marks) mark.toggleAttribute("data-lit", lit.includes(mark));
	});
	useLayoutEffect(() => {
		const board = ref.current;
		if (!board || sketch) return;
		const fit = () => fitFormulas(board);
		fit();
		void document.fonts?.ready.then(fit);
		// Fitting changes the height; only a new width needs another fit.
		let width = board.clientWidth;
		const observer = new ResizeObserver(() => {
			if (board.clientWidth === width) return;
			width = board.clientWidth;
			fit();
		});
		observer.observe(board);
		return () => observer.disconnect();
	}, [source, sketch]);
	return <div ref={ref} className="lh-board">{sketch ? <Sketch source={source} /> : <Markdown source={source} />}</div>;
}
