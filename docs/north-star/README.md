# North Star: cilytics

Serves the org North Star: [docs/NORTH_STAR.md](https://github.com/flisk-sh/.github/blob/main/docs/NORTH_STAR.md).

- **Metric:** share of CI runs that fail across flisk-sh repositories (the last 100 runs of each)
- **Baseline:** the first hourly snapshot, 2026-11-16, with 11.6% of runs failing (88.4% passing, from `history.json`)
- **Target:** ratio 2, lower is better: halve the failing share, to 5.8% or less
- **Result file:** `docs/north-star/result.json` (`value`, `baseline`, `unit`, `measuredAt`)

- **Measured by:** `node scripts/measure-north-star.mjs`, which reads the live https://cilytics.flisk.si/data.json (the hourly collect run's output) and takes `100 - totals.passRate`. GEL's north-star workflow (`.github/workflows/north-star.yml`) runs it each Monday and pushes the result, with its run link, to the `north-star` branch; `history.jsonl` there keeps every run. Nobody types the number in.
- **Why this metric:** the first version measured the share of green repositories against a 1.2x target. A share cannot go above 1, so over a 0.95 baseline that target could never be met. A failing share can fall, and its baseline is a recorded number.
- **Edge:** the pass rate has one decimal, so a perfect 100% reads as 0.1% failing (GEL needs a positive value).

## Measurement and brief

- **Last measurement:** 7.6% of runs failing vs the 11.6% baseline = 1.53x, target 2x, **not met**. `docs/north-star/result.json` is the output of `gel north-star --measure` (it runs `scripts/measure-north-star.mjs`), committed so the guard reads it from the repo. The weekly North star workflow keeps publishing newer numbers to the `north-star` branch.
- **Known limit:** the number is only as fresh as the live `data.json`. At the time of this measurement the newest snapshot was five days old (the hourly collect run was failing), which the brief reports as its "when" number instead of hiding it.
- **Brief:** `docs/gel.json` "brief" answers what, who, why, how, where and when. `node docs/bench/brief.mjs` writes the six numbers to `docs/brief.json`, each with the URL it was read from (the live `data.json`, the GitHub repository API, and this result file). There is no visitor counter this repository can read without credentials, so none is claimed: "who" is GitHub stars, labelled as such.
