// A visitor can type as soon as the page opens. One input a page, or the page would jump.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("the repository box has the cursor when the page opens, and nothing else does", () => {
	const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
	assert.equal(html.match(/<[^>]*\sautofocus[\s>]/g)?.length, 1);
	assert.match(html, /<input id="pick-in"[^>]* autofocus[\s>]/);
});
