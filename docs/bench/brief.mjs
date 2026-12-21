#!/usr/bin/env node
// Writes docs/brief.json: the six numbers behind the product brief in docs/gel.json ("brief"). Every number is read now,
// from the source named next to it, with no login. Run it after `gel north-star --measure`: the "what" number comes from
// docs/north-star/result.json and carries its measurement date.
//   node docs/bench/brief.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const day = (d = new Date()) => d.toISOString().slice(0, 10);
const getJson = async (url) => {
  const res = await fetch(url, { headers: { accept: "application/json", "user-agent": "flisk-cilytics-brief" }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
};

const ns = JSON.parse(readFileSync(join(root, "docs/north-star/result.json"), "utf8"));
const dataUrl = "https://cilytics.flisk.si/data.json";
const repoUrl = "https://api.github.com/repos/flisk-sh/cilytics";
const data = await getJson(dataUrl);
const repo = await getJson(repoUrl);
const ageHours = Math.round(((Date.now() - Date.parse(data.generatedAt)) / 3600000) * 10) / 10;

const brief = {
  what: { value: ns.value, unit: "% of CI runs failing", measuredAt: day(new Date(ns.measuredAt)), source: "docs/north-star/result.json" },
  who: { value: repo.stargazers_count, unit: "GitHub stars (the only count of users the repo can read)", measuredAt: day(), source: repoUrl },
  why: { value: data.totals.red, unit: "red workflows on the live dashboard", measuredAt: day(new Date(data.generatedAt)), source: dataUrl },
  how: { value: data.totals.runs, unit: "CI runs analysed in the latest snapshot", measuredAt: day(new Date(data.generatedAt)), source: dataUrl },
  where: { value: repo.forks_count, unit: "forks (own copies of the dashboard)", measuredAt: day(), source: repoUrl },
  when: { value: ageHours, unit: "hours since the newest snapshot", measuredAt: day(), source: dataUrl },
};
writeFileSync(join(root, "docs/brief.json"), JSON.stringify(brief, null, 2) + "\n");
console.log(JSON.stringify(brief));
