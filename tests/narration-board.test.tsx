import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { NarrationBoardBlock } from "../components/narration-board";

const render = (source: string) => renderToStaticMarkup(<NarrationBoardBlock source={source} parts={[]} />);

test("formulas, marked text and tables render with their marks", () => {
	assert.match(render("$$\\frac{\\mark{oben}{a}}{b}$$"), /katex-display.*lh-mark lh-mark-oben/s);
	assert.match(render("Fenster <<links:nur $N$ Wörter>> hier"), /<span class="lh-mark lh-mark-links">nur <span>.*katex.* Wörter<\/span> hier/s);
	const table = render("| A | B |\n|---|---|\n| <<x:1>> | $y$ |");
	assert.match(table, /<th>A<\/th><th>B<\/th>/);
	assert.match(table, /<td><span class="lh-mark lh-mark-x">1<\/span><\/td>/);
});

test("model text cannot add markup, links, images or scripts", () => {
	for (const source of [
		"<img src=x onerror=alert(1)>", "<script>alert(1)</script>", "[x](javascript:alert(1))", "![x](https://example.com/a.png)",
		"$\\href{javascript:alert(1)}{x}$", "$\\includegraphics{https://example.com/a.png}$", "$\\htmlStyle{position:fixed}{x}$",
		"$\\htmlClass{fixed inset-0}{x}$", "<<a:<img src=x onerror=alert(1)>>>", "$\\mark{a\" onclick=\"alert(1)}{x}$",
	]) {
		const html = render(source).replace(/&lt;.*?&gt;/gs, "");
		assert.doesNotMatch(html, /<(?:img|script|a|iframe)\b|\son\w+=|style="position|class="[^"]*\bfixed\b/, source);
	}
});
