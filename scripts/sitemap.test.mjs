import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("a page on its own domain gets a sitemap and a robots.txt that names it", () => {
	const out = mkdtempSync(join(tmpdir(), "sitemap-"));
	try {
		execFileSync(process.execPath, [fileURLToPath(new URL("sitemap.mjs", import.meta.url)), "cilytics.flisk.si", out]);
		assert.match(readFileSync(join(out, "sitemap.xml"), "utf8"), /<urlset [^>]*>\s*<url><loc>https:\/\/cilytics\.flisk\.si\/<\/loc><\/url>\s*<\/urlset>/);
		assert.match(readFileSync(join(out, "robots.txt"), "utf8"), /^Sitemap: https:\/\/cilytics\.flisk\.si\/sitemap\.xml$/m);
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
});

test("the action writes both files and publishes them", () => {
	const action = readFileSync(new URL("../action.yml", import.meta.url), "utf8");
	assert.match(action, /node "\$ACTION_PATH\/scripts\/sitemap\.mjs" "\$CNAME" cilytics-out/);
	assert.match(action, /for f in sitemap\.xml robots\.txt; do \[ -f "\$f" \] && git add "\$f"; done/);
});
