import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parse, stringify } from "yaml";
import { readYaml, shardSpecs, step } from "../helpers/workflows.mjs";
import {
  competitionTeamWriteYears,
  competitionDateStart,
  competitionYearBounds,
  currentCompetitionYear,
  formatCompetitionDate,
} from "../../shared/common/competition-year.mjs";

const testWorkflow = readYaml(".github/workflows/test.yml");
const { unit, e2e } = testWorkflow.jobs;
const shards = e2e.strategy.matrix.include;
const pnpmSetup = readYaml(".github/actions/setup-pnpm/action.yml").runs;
const packageManifest = JSON.parse(fs.readFileSync("package.json", "utf8"));

describe("CI workflow operational contracts", () => {
  it("runs unit tests in Seoul time and preserves the UTC/KST year boundary", () => {
    assert.equal(unit.env.TZ, "Asia/Seoul");
    assert.equal(currentCompetitionYear(new Date("2025-12-31T14:59:59.999Z")), 2025);
    assert.equal(currentCompetitionYear(new Date("2025-12-31T15:00:00.000Z")), 2026);
    assert.deepEqual(
      competitionTeamWriteYears({ now: new Date("2025-12-31T14:59:59.999Z") }),
      [2025, 2026],
    );
    assert.deepEqual(
      competitionTeamWriteYears({ now: new Date("2025-12-31T15:00:00.000Z") }),
      [2026, 2027],
    );
    assert.deepEqual(
      competitionTeamWriteYears({ now: new Date("2098-12-31T15:00:00.000Z") }),
      [2099],
    );
    assert.equal(competitionDateStart("2026-01-01"), Date.parse("2025-12-31T15:00:00.000Z"));
    assert.equal(formatCompetitionDate(Date.parse("2026-01-01T00:30:00.000Z")), "2026-01-01");
    assert.deepEqual(competitionYearBounds(2026), {
      from: Date.parse("2025-12-31T15:00:00.000Z"),
      toExclusive: Date.parse("2026-12-31T15:00:00.000Z"),
      to: Date.parse("2026-12-31T14:59:59.999Z"),
    });
    assert.deepEqual(competitionYearBounds(2099), {
      from: Date.parse("2098-12-31T15:00:00.000Z"),
      toExclusive: Date.parse("2099-12-31T15:00:00.000Z"),
      to: Date.parse("2099-12-31T14:59:59.999Z"),
    });
    assert.equal(competitionDateStart("2026-02-30"), null);
  });

  it("keeps the unit budget, timezone, pinned pnpm cache and one installation retry", () => {
    assert.equal(packageManifest.packageManager, "pnpm@11.25.0");
    assert.equal(unit["runs-on"], "ubuntu-latest");
    assert.equal(unit["timeout-minutes"], 15);
    const run = step(unit, "Run tests");
    assert.equal(run.env.NODE_OPTIONS, "--max-old-space-size=256");
    assert.match(run.run, /--max-old-space-size=256\b/);
    assert.match(run.run, /--test-concurrency=2\b/);
    assert.ok(run.run.includes("tests/**/*.test.mjs"));
    assert.equal(e2e.needs, "changes");
    assert.ok(!testWorkflow.jobs.toolchain);
    for (const job of [unit, e2e]) {
      const setup = step(job, "Set up pnpm");
      assert.equal(setup.uses, "./.github/actions/setup-pnpm");
      const install = step(job, "Install dependencies");
      assert.ok(job.steps.indexOf(setup) < job.steps.indexOf(install));
      assert.match(install.run, /pnpm install --frozen-lockfile/);
      for (const action of job.steps) {
        assert.doesNotMatch(action.uses || "", /pnpm\/setup|download-artifact/);
        assert.doesNotMatch(action.run || "", /package-lock\.json|\bnpm ci\b/);
      }
    }
    const key = "pnpm-home-v2.1.0-${{ runner.os }}-${{ runner.arch }}-${{ steps.pnpm-version.outputs.version }}";
    for (const cache of [step(pnpmSetup, "pnpm-cache"), step(pnpmSetup, "Save pnpm executable cache")]) {
      assert.equal(cache.with.key, key);
      assert.equal(cache.with["restore-keys"], undefined);
    }
    const setup = pnpmSetup.steps.filter(item => item.uses === "pnpm/setup@v2.1.0");
    assert.equal(setup.length, 2);
    assert.equal(setup[0]["continue-on-error"], true);
    assert.ok(setup.every(item => !item.with.cache));
    assert.match(setup[1].if, /steps\.pnpm-setup\.outcome == 'failure'/);
  });

  it("keys the browser cache by the installed Playwright version", () => {
    const install = step(e2e, "Install dependencies");
    const version = step(e2e, "playwright-version");
    const restore = step(e2e, "playwright-cache");
    const browsers = step(e2e, "playwright-install");
    const save = step(e2e, "Save Playwright cache");
    const positions = [install, version, restore, browsers, save].map(item => e2e.steps.indexOf(item));
    assert.deepEqual(positions, positions.toSorted((a, b) => a - b));
    assert.ok(version.run.includes("require('@playwright/test/package.json').version"));
    const key = "playwright-${{ runner.os }}-chromium-${{ steps.playwright-version.outputs.version }}";
    for (const cache of [restore, save]) assert.equal(cache.with.key, key);
    assert.equal(browsers.run.trim(), "pnpm exec playwright install chromium");
    assert.equal(save.if, "always() && steps.playwright-install.outcome == 'success' && steps.playwright-cache.outputs.cache-hit != 'true'");
  });

  it("imports service-scoped caches without exporting E2E shard caches", () => {
    const cached = step(e2e, "cached-build");
    const retry = step(e2e, "Build changed images (retry without cache import)");
    const scopes = [...cached.with.set.matchAll(/\.cache-from=type=gha,scope=([a-z-]+)-amd64/g)]
      .map(([, scope]) => scope).sort();
    assert.deepEqual(scopes, ["auth", "caddy", "calendar", "competition", "course", "email"]);
    for (const action of [cached, retry]) {
      assert.doesNotMatch(action.with.set || "", /cache-to=/);
      assert.equal(action.with.targets, "${{ steps.shard-plan.outputs.bake_targets }}");
      assert.equal(action.with.load, true);
    }
    assert.equal(cached["continue-on-error"], true);
    assert.equal(retry.if, "steps.cached-build.outcome == 'failure'");
    assert.doesNotMatch(retry.with.set || "", /cache-from=/);
  });

  it("keeps the Registration workspace under Competition and seeds users with Email running", () => {
    const { packages } = readYaml("pnpm-workspace.yaml");
    const { importers } = readYaml("pnpm-lock.yaml");
    assert.ok(packages.includes("competition/modules/registration/web"));
    assert.ok(!packages.includes("registration"));
    assert.ok(importers.competition);
    assert.ok(importers["competition/modules/registration/web"]);
    assert.equal(importers.registration, undefined);
    assert.equal(shards.find(row => row.shard === "registration").projects, "--project=registration");
    const userShards = shards.filter(row => row.seeds?.split(/\s+/).includes("users"));
    assert.ok(userShards.length > 0);
    for (const row of userShards) assert.ok(row.services.split(/\s+/).includes("email"), row.shard);
  });

  it("assigns every E2E spec to exactly one invocation, with or without explicit files", () => {
    const files = fs.readdirSync("tests/e2e", { recursive: true })
      .filter(file => file.endsWith(".spec.mjs")).map(file => "tests/e2e/" + file).sort();
    assert.equal(new Set(shards.map(row => row.shard)).size, shards.length);
    assert.deepEqual(shardSpecs(shards, files), files);
    const command = step(e2e, "Run E2E tests");
    assert.ok(command.run.includes("--no-deps"));
    assert.ok(command.run.includes("${{ matrix.projects }}"));
    assert.equal(command.env.E2E_SEEDS, "${{ matrix.seeds }}");
    assert.notDeepEqual(shardSpecs(shards.slice(1), files), files);
    assert.notDeepEqual(shardSpecs([...shards, shards[0]], files), files);
  });

  it("parses actions and folded matrix commands independently of indentation and unrelated steps", () => {
    const copy = structuredClone(testWorkflow);
    copy.jobs.e2e.steps.unshift({ name: "Other", run: "true" });
    const transformed = parse("# comment\n" + stringify(copy, { indent: 4, lineWidth: 0 }));
    assert.deepEqual(transformed.jobs.e2e.strategy.matrix.include, shards);
    assert.deepEqual(step(transformed.jobs.e2e, "cached-build"), step(e2e, "cached-build"));
  });
});
