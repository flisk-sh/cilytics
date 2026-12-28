import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const canonicalUrl = "https://cilytics.flisk.si/";
const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
const head = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? "";
const activeTags = head.replace(/<!--[\s\S]*?-->/g, "");

function metadata(key) {
	const entries = [...activeTags.matchAll(/<meta\s+(?:name|property)="([^"]+)"\s+content="([^"]*)"\s*>/g)];
	const matches = entries.filter(([, name]) => name === key);
	assert.equal(matches.length, 1, key);
	assert.ok(matches[0][2].trim(), key);
	return matches[0][2];
}

test("Cilytics declares one canonical page URL", () => {
	const canonical = [...activeTags.matchAll(/<link\s+rel="canonical"\s+href="([^"]+)"\s*>/g)];
	assert.deepEqual(canonical.map(([, href]) => href), [canonicalUrl]);
});

test("the title names Flisk", () => {
	assert.match(head, /<title>[^<]*Flisk/);
});

test("Cilytics has a complete Open Graph preview", () => {
	const title = head.match(/<title>([^<]+)<\/title>/i)?.[1];
	assert.equal(metadata("og:title"), title);
	assert.equal(metadata("og:description"), metadata("description"));
	assert.equal(metadata("og:url"), canonicalUrl);
	assert.equal(metadata("og:type"), "website");
	assert.equal(new URL(metadata("og:image")).protocol, "https:");
});

test("Cilytics has a matching large image card", () => {
	assert.equal(metadata("twitter:card"), "summary_large_image");
	assert.equal(metadata("twitter:title"), metadata("og:title"));
	assert.equal(metadata("twitter:description"), metadata("og:description"));
	assert.equal(metadata("twitter:image"), metadata("og:image"));
});

test("Cilytics offers a token field when GitHub's anonymous limit is used up", () => {
	assert.match(html, /cilytics-gh-token/);
	assert.match(html, /Authorization = "Bearer "/);
	assert.match(html, /tokenForm\(\)/);
});

test("?data= and ?history= accept only same-site paths and raw.githubusercontent.com", () => {
	const line = html.match(/const okUrl = .*;/)?.[0];
	assert.ok(line, "okUrl is defined");
	const okUrl = new Function(`${line}; return okUrl;`)();
	for (const good of ["/data.json", "./data.json", "../data.json", "https://raw.githubusercontent.com/flisk-sh/cilytics/cilytics-data/data.json"]) {
		assert.ok(okUrl(good), good);
	}
	for (const bad of ["//evil.com/x", "/\\evil.com/x", "https://evil.com/x", "javascript:alert(1)", "", null]) {
		assert.ok(!okUrl(bad), String(bad));
	}
});

test("Cilytics sets its text in Flisk Sans from the shared stylesheet, with no other text font", () => {
	const links = [...activeTags.matchAll(/<link\s+rel="stylesheet"\s+href="([^"]+)"/g)].map(([, href]) => href);
	assert.deepEqual(links, ["https://flisk.si/assets/fonts/flisk-sans.css?v=1"]);
	assert.match(html, /--sans:'Flisk Sans',system-ui/);
	assert.doesNotMatch(html, /Geist|fonts\.googleapis|fonts\.gstatic|@font-face/i);
	assert.equal(existsSync(new URL("../site/fonts", import.meta.url)), false);
});

test("Cilytics says Flisk Sans loads from GitHub, which sees the visitor's IP address", () => {
	assert.match(html, /<footer>[\s\S]*Flisk Sans[\s\S]*raw\.githubusercontent\.com[\s\S]*IP address[\s\S]*<\/footer>/);
});
