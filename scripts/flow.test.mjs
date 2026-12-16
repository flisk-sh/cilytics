import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { collectFlow, contributorCounts, lastUse, outsideUse, staleCount, usedByCount } from "./collect.mjs";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const day = (n) => new Date(NOW - n * 86400e3).toISOString();
const pr = (login, mergedAt, type = "User") => ({ mergedAt, author: login && { login, __typename: type } });

test("staleCount counts open pull requests untouched for more than 7 days", () => {
	assert.equal(staleCount([{ updated_at: day(1) }, { updated_at: day(7) }, { updated_at: day(7.1) }, { updated_at: day(40) }, {}], NOW), 2);
	assert.equal(staleCount([], NOW), 0);
});

test("contributorCounts counts people once, leaves bots and deleted accounts out, and needs two days to count as returning", () => {
	const prs = [
		pr("ann", day(1)), pr("ann", day(5)), // two days: returning
		pr("bob", "2026-12-10T08:00:00Z"), pr("bob", "2026-12-10T20:00:00Z"), // two PRs, one day
		pr("dependabot", day(1), "Bot"), pr("dependabot", day(9), "Bot"),
		pr(null, day(2)),
	];
	assert.deepEqual(contributorCounts(prs), { contributors: 2, returningContributors: 1 });
	assert.deepEqual(contributorCounts([]), { contributors: 0, returningContributors: 0 });
});

test("usedByCount counts repositories, not files", () => {
	const item = (full_name) => ({ repository: { full_name } });
	assert.equal(usedByCount([item("a/b"), item("a/b"), item("c/d")]), 2);
	assert.equal(usedByCount([]), 0);
});

// A fake GitHub: GraphQL answers come from `prs`, code search from `files`.
function github(t, { prs = [], files = [], counts = { opened: 5, closed: 4, open: 9 }, graphqlStatus = 200, searchStatus = 200, errors, cap = 1000 } = {}) {
	const calls = [];
	const token = process.env.GITHUB_TOKEN;
	process.env.GITHUB_TOKEN = "test";
	t.after(() => { if (token === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = token; });
	t.mock.method(console, "warn", () => {});
	t.mock.method(globalThis, "fetch", async (url, init = {}) => {
		const u = new URL(url);
		if (u.pathname === "/search/code") {
			calls.push({ code: u.searchParams.get("q") });
			if (searchStatus !== 200) return Response.json({}, { status: searchStatus });
			return Response.json({ total_count: files.length, items: files.map((full_name) => ({ repository: { full_name } })) });
		}
		const { query, variables } = JSON.parse(init.body);
		calls.push(variables);
		if (graphqlStatus !== 200) return Response.json({}, { status: graphqlStatus });
		if (errors) return Response.json({ errors });
		if (/opened:/.test(query)) return Response.json({ data: Object.fromEntries(Object.entries(counts).map(([k, issueCount]) => [k, { issueCount }])) });
		const [, from, to] = /merged:(\S+)\.\.(\S+)/.exec(variables.q);
		const hit = prs.filter((p) => Date.parse(p.mergedAt) >= Date.parse(from) && Date.parse(p.mergedAt) <= Date.parse(to));
		const at = Number(variables.after ?? 0), nodes = hit.slice(0, cap).slice(at, at + 100), next = at + 100;
		return Response.json({ data: { search: { issueCount: hit.length, nodes, pageInfo: { hasNextPage: next < Math.min(hit.length, cap), endCursor: String(next) } } } });
	});
	return calls;
}

test("collectFlow reads issue counts, contributors and outside use", async (t) => {
	const calls = github(t, { prs: [pr("ann", day(1)), pr("ann", day(3)), pr("bob", day(2))], files: ["x/y", "x/y"] });
	assert.deepEqual(await collectFlow("acme", 3, NOW, outsideUse("filename:acme.json")), {
		days: 30, staleDays: 7, stalePRs: 3, issuesOpened: 5, issuesClosed: 4, issuesOpen: 9, contributors: 2, returningContributors: 1, usedBy: 1,
	});
	const queries = calls.flatMap((c) => Object.values(c)).filter((v) => /user:/.test(v ?? ""));
	assert.ok(queries.length >= 4);
	for (const q of queries) assert.match(q, /user:acme is:public/, "only public data may reach the published snapshot");
});

test("collectFlow splits the window so GitHub's 1000-result search cap hides nobody", async (t) => {
	const prs = Array.from({ length: 2600 }, (_, i) => pr(`p${i}`, new Date(NOW - i * 900e3).toISOString()));
	github(t, { prs });
	assert.equal((await collectFlow("acme", 0, NOW)).contributors, 2600);
});

test("collectFlow shows no number, never zero, for what GitHub does not answer", async (t) => {
	const nothing = { days: 30, staleDays: 7, stalePRs: 2, issuesOpened: null, issuesClosed: null, issuesOpen: null, contributors: null, returningContributors: null, usedBy: null };
	github(t, { graphqlStatus: 403, searchStatus: 403 });
	assert.deepEqual(await collectFlow("acme", 2, NOW, outsideUse("q", async () => {})), nothing);
	github(t, { errors: [{ message: "Something went wrong" }], searchStatus: 422 });
	assert.deepEqual(await collectFlow("acme", 2, NOW, outsideUse("q", async () => {})), nothing);
});

test("a GitHub error cannot start a new log line", async (t) => {
	github(t, { errors: [{ message: "bad\r\n::error::forged" }] });
	await collectFlow("acme", 0, NOW);
	const lines = console.warn.mock.calls.map((c) => c.arguments[0]);
	assert.equal(lines.length, 2);
	for (const l of lines) assert.doesNotMatch(l, /[\r\n]/);
});

test("outside use waits and asks again when code search is rate limited, then gives up with no number", async (t) => {
	github(t, { files: ["x/y"] });
	const answer = globalThis.fetch;
	let refusals = 2;
	t.mock.method(globalThis, "fetch", async (url, init) =>
		new URL(url).pathname === "/search/code" && refusals-- > 0 ? Response.json({}, { status: 429, headers: { "retry-after": refusals ? "8" : "720" } }) : answer(url, init));
	const waits = [];
	const pause = async (s) => { waits.push(s); };
	assert.equal(await outsideUse("q", pause), 1);
	assert.deepEqual(waits, [9, 61]);
	refusals = Infinity;
	waits.length = 0;
	assert.equal(await outsideUse("q", pause), null);
	assert.equal(waits.length, 7);
});

test("lastUse gives the newest earlier count with its date, and nothing when there is none", () => {
	assert.deepEqual(lastUse([{ at: "a", usedBy: 1 }, { at: "b", usedBy: 0 }, { at: "c", usedBy: null }, { at: "d" }]), { usedBy: 0, usedByAt: "b" });
	assert.deepEqual(lastUse([{ at: "a" }]), {});
});

test("collectFlow without a usage query does not search code", async (t) => {
	const calls = github(t);
	assert.equal((await collectFlow("acme", 0, NOW)).usedBy, null);
	assert.ok(!calls.some((c) => "code" in c));
});

test("the page shows the flow tiles and their trends", () => {
	const html = readFileSync(new URL("../site/index.html", import.meta.url), "utf8");
	assert.match(html, /id="kf"/);
	for (const key of ["usedBy", "contributors", "stalePRs", "issuesOpen"]) assert.match(html, new RegExp(`data-v="${key}"`), key);
});
