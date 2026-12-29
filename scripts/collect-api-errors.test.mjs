import assert from "node:assert/strict";
import { test } from "node:test";
import { collect } from "./collect.mjs";

const NOW = Date.parse("2026-12-06T08:00:00Z");
const repo = (name) => ({
	name,
	html_url: `https://github.com/acme/${name}`,
	default_branch: "main",
	pushed_at: new Date(NOW).toISOString(),
	archived: false,
	fork: false,
});
const json = (value, init) => Response.json(value, init);

function api(t, fail) {
	const paths = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		const { pathname, searchParams } = new URL(url);
		paths.push(pathname);
		const error = fail(pathname, searchParams);
		if (error) return error;
		if (pathname === "/users/acme") return json({ type: "Organization" });
		if (pathname === "/orgs/acme/repos") return json([repo("first"), repo("second")]);
		if (pathname.endsWith("/actions/runs")) return json({ workflow_runs: [] });
		return json([]);
	});
	return paths;
}

for (const [name, response] of [
	["the exhausted primary quota", () => json({}, { status: 403, headers: { "x-ratelimit-remaining": "0" } })],
	["a retry-after response", () => json({}, { status: 403, headers: { "retry-after": "60" } })],
	["a secondary limit described in the response body", () => json({ message: "You have exceeded a secondary rate limit." }, { status: 403 })],
]) {
	test(`collect stops after GitHub reports ${name}`, async (t) => {
		const paths = api(t, (path) => path === "/repos/acme/first/actions/runs" ? response() : null);
		await assert.rejects(collect(NOW, "acme", Infinity), /rate limit/i);
		assert.ok(!paths.includes("/repos/acme/second/actions/runs"));
	});
}

for (const state of ["open", "closed"]) {
	test(`collect continues after an individual repository cannot list its ${state} pull requests`, async (t) => {
		const paths = api(t, (path, query) =>
			path === "/repos/acme/first/pulls" && query.get("state") === state
				? json({ message: "Resource not accessible by integration" }, { status: 403 })
				: null);
		const warnings = t.mock.method(console, "warn", () => {});
		const data = await collect(NOW, "acme", Infinity);
		assert.deepEqual(data.repos.map((r) => r.name), ["second"]);
		assert.ok(paths.includes("/repos/acme/second/actions/runs"));
		assert.match(warnings.mock.calls[0].arguments[0], /skipping acme\/first.*HTTP 403/);
	});
}

test("collect counts the default files of the account's public .github repository on every repo", async (t) => {
	t.mock.method(globalThis, "fetch", async (url) => {
		const { pathname } = new URL(url);
		if (pathname === "/users/acme") return json({ type: "Organization" });
		if (pathname === "/orgs/acme/repos") return json([repo("first"), repo(".github")]);
		if (pathname.endsWith("/actions/runs")) return json({ workflow_runs: [] });
		if (pathname === "/repos/acme/.github/contents/") return json([{ type: "file", name: "CONTRIBUTING.md" }]);
		return json([]);
	});
	t.mock.method(console, "warn", () => {});
	const d = await collect(NOW, "acme", Infinity);
	const check = d.repos.find((r) => r.name === "first").oss.checks.find((c) => c.id === "contributing");
	assert.deepEqual([check.pass, check.inherited], [true, true]);
});
