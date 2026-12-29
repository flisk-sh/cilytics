// Cilytics collector: a deterministic snapshot of CI across a GitHub org or user account, for checks/index.html.
//
//   GITHUB_TOKEN=... CILYTICS_ORG=<org or user> node scripts/collect.mjs --out data.json [--scores scores.json [--scores-repo owner/repo] [--scores-url https://.../{id}.mjs]] [--history history.json]
//
// The account is CILYTICS_ORG, else the owner of the repository running in Actions, else flisk-sh (this project's own dogfood). CILYTICS_MAX_REPOS caps
// how many repos are read (most recently pushed first). For every public, non-archived, non-fork repo pushed in the last 90 days it reads the last 100 workflow runs on the
// default branch (pull-request runs excluded) and keeps, per workflow, the newest completed run. A workflow is red when
// that run failed or timed out. Pass rate counts success against failure and timed_out only; cancelled, skipped and
// neutral runs are left out. No model, no guessing: the same API answers give the same file.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ACTIVE_DAYS, deliveryMetrics, HISTORY_MAX, LIVE_GUARDS, featuredRow, northStarFrom, scanRepo, dailyCounts, defaultFileNames, findGelRun, gelFromRecord, isGelRun, median, percentile, repoEntry, sdlcFlags, summarizeRuns, totals, workflowStats } from "../site/scan.mjs";

export { deliveryMetrics, dailyCounts, findGelRun, gelFromRecord, isGelRun, median, percentile, sdlcFlags, summarizeRuns, totals, workflowStats };

// Pure: which account to read. An explicit setting wins, then the Actions repo owner, then flisk-sh.
export const resolveOrg = (env = process.env) => env.CILYTICS_ORG || env.GITHUB_REPOSITORY_OWNER || "flisk-sh";
// Pure: the repo-list endpoint for an account type from GET /users/{name} ("Organization" or "User").
export const reposPath = (type, name) => (type === "User" ? `/users/${name}/repos?type=owner&sort=pushed` : `/orgs/${name}/repos?type=public&sort=pushed`);
// Pure: a status worth another try (a GitHub 5xx or a network blip), not a real answer like 404 or 403.
export const retryable = (status) => status == null || status >= 500;
// Skip a repository with its own access error. A rate limit affects the entire collection.
export const unreachable = (err) => !err?.rateLimited && [403, 404, 451].includes(err?.status);

async function isRateLimited(response) {
	if (response?.status === 429) return true;
	if (response?.status !== 403) return false;
	if (response.headers.has("retry-after") || response.headers.get("x-ratelimit-remaining") === "0") return true;
	const body = await response.json().catch(() => null);
	return /rate limit/i.test(body?.message ?? "");
}

export async function gh(path, tries = 4, wait = 1000, init = {}) {
	for (let n = 1; ; n++) {
		let res = null;
		try {
			res = await fetch(`https://api.github.com${path}`, {
				...init,
				headers: {
					accept: "application/vnd.github+json",
					"x-github-api-version": "2022-11-28",
					...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
				},
			});
		} catch {}
		if (res?.ok) return res.json();
		if (n >= tries || !retryable(res?.status)) {
			const status = res?.status;
			const rateLimited = await isRateLimited(res);
			const detail = rateLimited ? `GitHub rate limit (HTTP ${status})` : `HTTP ${status ?? "network error"}`;
			throw Object.assign(new Error(`${path}: ${detail}`), { status, rateLimited, retryAfter: Number(res?.headers?.get("retry-after")) || 0 });
		}
		await new Promise((r) => setTimeout(r, wait * 2 ** n));
	}
}

async function ghAll(path) {
	const out = [];
	for (let page = 1; page <= 10; page++) {
		const sep = path.includes("?") ? "&" : "?";
		const batch = await gh(`${path}${sep}per_page=100&page=${page}`);
		out.push(...batch);
		if (batch.length < 100) break;
	}
	return out;
}

// Download the gel-record artifact of a run and return gel-record.jsonl's text. Throws on any failure.
async function fetchGelRecord(run, org) {
	const headers = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", authorization: `Bearer ${process.env.GITHUB_TOKEN}` };
	const repo = run.repository?.full_name ?? `${org}/${run.repository?.name}`;
	const list = await gh(`/repos/${repo}/actions/runs/${run.id}/artifacts`);
	const art = (list.artifacts || []).find((a) => a.name === "gel-record" && !a.expired);
	if (!art) throw new Error("no gel-record artifact");
	// The archive URL redirects to a signed host; follow it by hand so the token is not sent there.
	let res = await fetch(art.archive_download_url, { headers, redirect: "manual" });
	if (res.status >= 300 && res.status < 400) res = await fetch(res.headers.get("location"));
	if (!res.ok) throw new Error(`artifact download: HTTP ${res.status}`);
	const dir = mkdtempSync(join(tmpdir(), "gel-"));
	try {
		const zip = join(dir, "a.zip");
		writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
		return execFileSync("unzip", ["-p", zip, "gel-record.jsonl"], { encoding: "utf8", maxBuffer: 16e6 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// A repo file's text through the contents API, or null when it (or the ref) is missing.
async function repoText(full, path, ref) {
	try {
		const f = await gh(`/repos/${full}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(ref)}`);
		return Buffer.from(f.content ?? "", "base64").toString("utf8");
	} catch {
		return null;
	}
}

// A repo file as parsed JSON, or null when it is missing or not JSON.
async function repoJson(full, path, ref) {
	try {
		const t = await repoText(full, path, ref);
		return t == null ? null : JSON.parse(t);
	} catch {
		return null;
	}
}

// GEL's scheduled north-star workflow publishes each measurement to this branch (the result at its usual path, plus
// history.jsonl with one line per run), because a bot cannot commit to a default branch that needs a reviewed PR.
export const NS_BRANCH = "north-star";
const measuredAt = (r) => { const t = Date.parse(r?.measuredAt); return Number.isNaN(t) ? -Infinity : t; };

// The repo's north star: docs/gel.json (or a root gel.json) names it, its result file holds the number. GitHub only, no
// checkout. A repo without a GEL config is skipped without an API call.
export async function collectNorthStar(full, ref, rootNames, now, read = repoJson, readText = repoText) {
	const path = rootNames.includes("docs") ? "docs/gel.json" : rootNames.includes("gel.json") ? "gel.json" : null;
	let cfg = path ? await read(full, path, ref) : null;
	if (!cfg && path === "docs/gel.json" && rootNames.includes("gel.json")) cfg = await read(full, "gel.json", ref);
	const ns = cfg?.north_star;
	if (!ns || typeof ns !== "object") return null;
	const p = typeof ns.result === "string" && ns.result.trim() ? ns.result.trim().replace(/^\.\//, "") : null;
	if (!p) return northStarFrom(cfg, null, now);
	// the newer of the committed file and the one a run published (the committed one wins a tie), as GEL's guard judges it
	const [committed, measured, history] = await Promise.all([read(full, p, ref), read(full, p, NS_BRANCH), readText(full, "history.jsonl", NS_BRANCH)]);
	const result = measured && (!committed || measuredAt(measured) > measuredAt(committed)) ? measured : committed;
	const runs = history ? history.split("\n").filter((l) => l.trim()).length : 0;
	return northStarFrom(cfg, result, now, { runs });
}

export const FLOW_DAYS = 30;
export const STALE_DAYS = 7;

// Pure: open pull requests nobody has touched for more than STALE_DAYS.
export const staleCount = (pulls, now) => pulls.filter((p) => Date.parse(p.updated_at) < now - STALE_DAYS * 86400e3).length;

// Pure: merged pull requests -> how many people merged one, and how many did so on two or more days. Bots are left out.
// Members are not split from outsiders: a workflow token cannot see private org membership and would count them wrong.
export function contributorCounts(pulls) {
	const days = new Map();
	for (const p of pulls) {
		if (p.author?.__typename !== "User") continue;
		days.set(p.author.login, (days.get(p.author.login) ?? new Set()).add(p.mergedAt.slice(0, 10)));
	}
	return { contributors: days.size, returningContributors: [...days.values()].filter((d) => d.size > 1).length };
}

// Pure: code search hits are files; one project can hold several.
export const usedByCount = (items) => new Set(items.map((i) => i.repository.full_name)).size;

async function graphql(query, variables) {
	const res = await gh("/graphql", 4, 1000, { method: "POST", body: JSON.stringify({ query, variables }) });
	// our own words, not the response text, so an answer can never write to the log
	if (res.errors?.length) throw new Error(res.errors.some((e) => e.type === "RATE_LIMITED") ? "graphql: rate limit" : "graphql: GitHub answered with an error");
	return res.data;
}

const MERGED_QUERY = "query($q:String!,$after:String){search(query:$q,type:ISSUE,first:100,after:$after){issueCount pageInfo{hasNextPage endCursor} nodes{... on PullRequest{mergedAt author{login __typename}}}}}";
const ISSUES_QUERY = "query($o:String!,$c:String!,$n:String!){opened:search(query:$o,type:ISSUE,first:1){issueCount} closed:search(query:$c,type:ISSUE,first:1){issueCount} open:search(query:$n,type:ISSUE,first:1){issueCount}}";
const SEARCH_CAP = 1000; // GitHub returns at most this many results per search
const stamp = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

// Every pull request merged between two times. A window with more results than GitHub returns is split in half.
async function mergedPulls(scope, from, to) {
	const q = `${scope} is:pr is:merged merged:${stamp(from)}..${stamp(to)}`;
	const out = [];
	for (let after = null; ; ) {
		const { search } = await graphql(MERGED_QUERY, { q, after });
		if (search.issueCount > SEARCH_CAP && to - from > 2000) {
			const mid = Math.floor((from + to) / 2000) * 1000;
			return [...(await mergedPulls(scope, from, mid)), ...(await mergedPulls(scope, mid + 1000, to))];
		}
		out.push(...search.nodes);
		if (!search.pageInfo.hasNextPage) return out;
		after = search.pageInfo.endCursor;
	}
}

async function issueCounts(scope, since) {
	const d = await graphql(ISSUES_QUERY, { o: `${scope} is:issue created:>=${since}`, c: `${scope} is:issue closed:>=${since}`, n: `${scope} is:issue is:open` });
	return { issuesOpened: d.opened.issueCount, issuesClosed: d.closed.issueCount, issuesOpen: d.open.issueCount };
}

const SEARCH_TRIES = 8, SEARCH_WAIT = 60; // seconds
const pauseFor = (seconds) => new Promise((r) => setTimeout(r, seconds * 1000));

// Code search turns workflow tokens away at random (HTTP 429 with the quota unused) and answers the same request a little
// later, often long before the Retry-After it named. So wait a short while and ask again.
async function searchCode(path, pause) {
	for (let n = 1; ; n++) {
		try {
			return await gh(path);
		} catch (err) {
			if (!err.rateLimited || n >= SEARCH_TRIES) throw err;
			await pause(Math.min(err.retryAfter || SEARCH_WAIT, SEARCH_WAIT) + 1);
		}
	}
}

async function usedBy(query, pause) {
	const items = [];
	for (let page = 1; page <= SEARCH_CAP / 100; page++) {
		const batch = (await searchCode(`/search/code?q=${encodeURIComponent(query)}&per_page=100&page=${page}`, pause)).items;
		items.push(...batch);
		if (batch.length < 100) break;
	}
	return usedByCount(items);
}

// How many public repos match the usage query, or null. The collector starts this first and reads the answer last, so its
// waits run beside the rest of the work and add little time.
export async function outsideUse(query = process.env.CILYTICS_USAGE_QUERY, pause = pauseFor) {
	if (!query || !process.env.GITHUB_TOKEN) return null; // code search refuses anonymous callers
	try {
		return await usedBy(query, pause);
	} catch (err) {
		console.warn(`no outside use: ${err.message}`);
		return null;
	}
}

// Pure: the newest count an earlier snapshot read, for an hour in which GitHub answered none of the tries.
export function lastUse(history) {
	const p = history.findLast((x) => x.usedBy != null);
	return p ? { usedBy: p.usedBy, usedByAt: p.at } : {};
}

// Work waiting on people, and who the account reaches. Every search asks for public data only, because the snapshot is
// published. These numbers are extra: one GitHub does not answer is null (a dash on the page) and never stops the snapshot.
export async function collectFlow(org, stalePRs, now, use = outsideUse()) {
	const scope = `user:${org} is:public archived:false`;
	const since = now - FLOW_DAYS * 86400e3;
	const or = async (label, read, fallback) => {
		try {
			return await read();
		} catch (err) {
			console.warn(`no ${label}: ${err.message}`);
			return fallback;
		}
	};
	const signedIn = Boolean(process.env.GITHUB_TOKEN); // GraphQL refuses anonymous callers
	const noIssues = { issuesOpened: null, issuesClosed: null, issuesOpen: null }, noPeople = { contributors: null, returningContributors: null };
	return {
		days: FLOW_DAYS,
		staleDays: STALE_DAYS,
		stalePRs,
		...(signedIn ? await or("issue counts", () => issueCounts(scope, stamp(since)), noIssues) : noIssues),
		...(signedIn ? await or("contributor counts", async () => contributorCounts(await mergedPulls(scope, since, now)), noPeople) : noPeople),
		usedBy: await use,
	};
}

// Pure: the runs whose workflow the repository still has. GitHub leaves a deleted workflow out of its list, but keeps its runs.
export const existingRuns = (runs, workflows) => {
	const ids = new Set(workflows.map((w) => w.id));
	return runs.filter((r) => ids.has(r.workflow_id));
};

// A deleted workflow never runs again, so one that failed last would stay red for good. Asked only where something is red.
async function dropDeleted(runs, repo) {
	if (!summarizeRuns(runs).red) return runs;
	try {
		const { total_count, workflows } = await gh(`/repos/${repo}/actions/workflows?per_page=100`);
		return total_count > workflows.length ? runs : existingRuns(runs, workflows);
	} catch {
		return runs;
	}
}

async function collectGel(runs, org) {
	const run = findGelRun(runs);
	if (!run) return { installed: false };
	try {
		return gelFromRecord(await fetchGelRecord(run, org), run);
	} catch {
		return gelFromRecord(null, run);
	}
}

export async function collect(now, org = resolveOrg(), maxRepos = Number(process.env.CILYTICS_MAX_REPOS) || Infinity) {
	const cutoff = now - ACTIVE_DAYS * 86400e3;
	const owner = await gh(`/users/${org}`); // works for organizations and users alike
	const all = await ghAll(reposPath(owner.type, org));
	const active = all.filter((r) => !r.archived && !r.fork && Date.parse(r.pushed_at) >= cutoff).slice(0, maxRepos);
	const repos = [], allRuns = [], allPulls = [];
	let stalePRs = 0;
	const use = outsideUse();
	// GitHub applies the account's default files only from a public `.github` repository.
	const defaultNames = all.some((r) => r.name === ".github" && !r.private) ? await defaultFileNames(org, gh) : [];
	for (const r of active) {
		let runs, prs, pulls;
		try {
			runs = (await gh(`/repos/${org}/${r.name}/actions/runs?branch=${encodeURIComponent(r.default_branch)}&per_page=100&exclude_pull_requests=true`)).workflow_runs;
			prs = await ghAll(`/repos/${org}/${r.name}/pulls?state=open`);
			// One page of recently closed pull requests is enough for most repos' 30-day window.
			pulls = await gh(`/repos/${org}/${r.name}/pulls?state=closed&sort=updated&direction=desc&per_page=100`);
		} catch (err) {
			if (!unreachable(err)) throw err;
			console.warn(`skipping ${org}/${r.name}: ${err.message}`);
			continue;
		}
		const current = await dropDeleted(runs, `${org}/${r.name}`);
		allRuns.push(...runs);
		allPulls.push(...pulls);
		stalePRs += staleCount(prs, now);
		let rootNames = [];
		try {
			rootNames = (await gh(`/repos/${org}/${r.name}/contents/?ref=${encodeURIComponent(r.default_branch)}`)).map((f) => f.name);
		} catch {}
		let githubNames = [];
		try {
			githubNames = (await gh(`/repos/${org}/${r.name}/contents/.github?ref=${encodeURIComponent(r.default_branch)}`)).map((f) => f.name);
		} catch {}
		const gel = await collectGel(runs, org);
		const northStar = await collectNorthStar(`${org}/${r.name}`, r.default_branch, rootNames, now);
		repos.push(repoEntry({ repo: r, runs: current, openPRs: prs.length, rootNames, githubNames, defaultNames, gel, now, pulls, northStar }));
	}
	repos.sort((a, b) => b.red - a.red || (a.passRate ?? 101) - (b.passRate ?? 101) || a.name.localeCompare(b.name));
	const skipped = all.length - active.length;
	return { org, ownerType: owner.type, generatedAt: new Date(now).toISOString(), activeDays: ACTIVE_DAYS, skipped, totals: totals(repos), delivery: deliveryMetrics({ runs: allRuns, pulls: allPulls, now }), flow: await collectFlow(org, stalePRs, now, use), repos };
}

// GEL's guards are plain modules with no imports, so they load from a pinned commit through a data: URL.
const GEL_BASE = "https://raw.githubusercontent.com/flisk-sh/gel/438cd8b5e2c9c72abc7482b6be948008f5d748d4/";
async function loadGuards() {
	const guards = {};
	for (const n of LIVE_GUARDS) {
		try {
			const res = await fetch(`${GEL_BASE}guards/${n}/index.mjs`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const src = await res.text();
			guards[n] = await import(`data:text/javascript;base64,${Buffer.from(src).toString("base64")}`);
		} catch {}
	}
	return guards;
}

// Scan each featured repo (the same scan the page runs live) and keep one small row per repo. A repo that fails is left out.
export async function collectFeatured(list, now) {
	const guards = await loadGuards();
	const text = async (url) => (await fetch(url)).text();
	const rows = [], scans = {};
	for (const full of list) {
		try {
			const snap = await scanRepo(full, { json: gh, text, guards, now });
			rows.push(featuredRow(snap));
			scans[full] = snap; // the page shows this instantly and when GitHub's anonymous limit blocks a live scan
		} catch {}
	}
	return { generatedAt: new Date(now).toISOString(), rows, scans };
}

// A long list (Ranker's repos) cannot all be scanned in one run under the workflow token's hourly quota, so each run scans one
// rotating window of `size` repos and keeps the other rows from the previous run. Pure: returns the repos to scan now.
export function rankedWindow(list, turn, size) {
	const all = [...new Set(list)].sort((a, b) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
	if (all.length <= size) return all;
	const start = (turn * size) % all.length;
	return Array.from({ length: size }, (_, i) => all[(start + i) % all.length]);
}

// Pure: rows from this run replace the previous run's rows for the same repo; a repo no longer in the list is dropped.
export function mergeRankedRows(list, prevRows, newRows) {
	const keep = new Set(list), by = new Map();
	for (const r of prevRows) if (keep.has(r.repo)) by.set(r.repo, r);
	for (const r of newRows) by.set(r.repo, r);
	return [...by.values()];
}

// Pure: which window a run takes. The workflow's run number moves one window a run, however often it runs; the clock is
// for a run outside Actions.
export const windowTurn = (now, run) => Number(run) || Math.floor(now / 3600000);

export async function collectRanked(list, prevRows, now, size = 60) {
	const guards = await loadGuards();
	const text = async (url) => (await fetch(url)).text();
	const fresh = [];
	for (const full of rankedWindow(list, windowTurn(now, process.env.GITHUB_RUN_NUMBER), size)) {
		try {
			fresh.push({ ...featuredRow(await scanRepo(full, { json: gh, text, guards, now })), at: new Date(now).toISOString() });
		} catch {}
	}
	return mergeRankedRows(list, prevRows, fresh);
}

const readJson = (file, fallback) => {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return fallback;
	}
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const { values } = parseArgs({ options: { out: { type: "string" }, scores: { type: "string" }, "scores-repo": { type: "string" }, "scores-url": { type: "string" }, history: { type: "string" }, featured: { type: "string" }, "featured-out": { type: "string" }, ranked: { type: "string" }, "ranked-prev": { type: "string" } } });
	const data = await collect(Date.now());
	if (values.scores) {
		const rows = readJson(values.scores, []);
		data.scores = {
			repo: values["scores-repo"] ?? null,
			url: /^https:\/\//.test(values["scores-url"] ?? "") ? values["scores-url"] : null,
			rows: rows.map(({ id, title, mode, unit, value, baseline, target, status, summary, better }) => ({
				id, title, mode, unit, value, baseline, target, status, summary, better,
			})),
		};
	}
	if (values.history) {
		const history = readJson(values.history, []);
		const t = data.totals;
		history.push({
			at: data.generatedAt,
			red: t.red,
			redRepos: t.redRepos,
			passRate: t.passRate,
			openPRs: t.openPRs,
			runs: t.runs,
			flaky: t.flaky,
			gelRepos: t.gelRepos,
			northStars: t.northStars,
			northStarsMet: t.northStarsMet,
			mergedPerDay: data.delivery?.mergedPerDay ?? null,
			firstPassRate: data.delivery?.firstPassRate ?? null,
			changeFailureRate: data.delivery?.changeFailureRate ?? null,
			stalePRs: data.flow.stalePRs,
			issuesOpen: data.flow.issuesOpen,
			contributors: data.flow.contributors,
			returningContributors: data.flow.returningContributors,
			usedBy: data.flow.usedBy,
			scoresFailing: data.scores ? data.scores.rows.filter((r) => ["fail", "error"].includes(r.status)).length : null,
		});
		if (data.flow.usedBy == null) Object.assign(data.flow, lastUse(history)); // the trend keeps its gap, the tile its last count
		writeFileSync(values.history, `${JSON.stringify(history.slice(-HISTORY_MAX))}\n`);
	}
	if (values.featured && values["featured-out"]) {
		const f = await collectFeatured(readJson(values.featured, []), Date.now());
		// --ranked: a long list (Ranker's repos) scanned one rotating window per run, the rest kept from the previous run.
		// Without this the input was parsed and silently ignored, and the action's Ranker step did nothing. The rows merge
		// into the featured write below, so there is still one place that writes the file.
		if (values.ranked) {
			const list = readJson(values.ranked, []).filter((x) => typeof x === "string");
			const prev = readJson(values["ranked-prev"], { rows: [] }).rows || [];
			const ranked = await collectRanked(list, prev, Date.now());
			const seen = new Set(f.rows.map((r) => r.repo));
			f.rows.push(...ranked.filter((r) => !seen.has(r.repo)));
		}
		writeFileSync(values["featured-out"], `${JSON.stringify({ generatedAt: f.generatedAt, rows: f.rows })}\n`);
		writeFileSync(values["featured-out"].replace(/featured-scores\.json$/, "featured-scans.json"), `${JSON.stringify({ generatedAt: f.generatedAt, scans: f.scans })}\n`);
	}
	const json = `${JSON.stringify(data, null, 1)}\n`;
	if (values.out) writeFileSync(values.out, json);
	else process.stdout.write(json);
}
