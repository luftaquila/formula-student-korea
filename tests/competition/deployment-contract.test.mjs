import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { imagePlan, readYaml, runStep, step } from "../helpers/workflows.mjs";
import uiModules from "../../competition/ui-modules.json" with { type: "json" };
import { servicePort } from "../../shared/server/services.mjs";

const build = readYaml(".github/workflows/build.yml");
const test = readYaml(".github/workflows/test.yml");
const workspace = readYaml("pnpm-workspace.yaml");

function copiedInputs() {
  return fs.readFileSync("competition/Dockerfile", "utf8").split("\n")
    .filter((line) => /^COPY\s/.test(line))
    .map((line) => {
      const tokens = line.trim().split(/\s+/).slice(1);
      const options = tokens.filter((token) => token.startsWith("--"));
      const paths = tokens.filter((token) => !token.startsWith("--"));
      return { stage: options.find((token) => token.startsWith("--from="))?.slice(7),
        sources: paths.slice(0, -1), destination: paths.at(-1).replace(/\/$/, "") };
    });
}

describe("Competition deployment contract", () => {
  it("keeps the seven public UI names and resolves their nested source and image directories", () => {
    assert.deepEqual(Object.keys(uiModules), ["entry", "queue", "registration", "inspection", "traffic", "score", "documents"]);
    assert.equal(uiModules.entry, "teams");
    const copies = copiedInputs();
    for (const [name, directory] of Object.entries(uiModules)) {
      const root = `competition/modules/${directory}`;
      assert.ok(fs.existsSync(`${root}/index.mjs`));
      assert.ok(fs.existsSync(`${root}/web/package.json`));
      assert.ok(workspace.packages.includes(`${root}/web`));
      assert.ok(!fs.existsSync(`${root}/package.json`), "backend dependencies belong to Competition");
      assert.ok(copies.some((copy) => !copy.stage && copy.sources.includes(`${root}/web/package.json`)));
      assert.ok(copies.some((copy) => copy.sources.includes(`${root}/server`) && copy.destination === `${root}/server`));
      assert.ok(copies.some((copy) => copy.stage === `${name}-web`
        && copy.sources.includes(`/workspace/${root}/web/dist`) && copy.destination === `${root}/web/dist`));
    }
    assert.ok(copies.some((copy) => copy.sources.includes("competition/ui-modules.json")));
  });

  it("builds the Competition image for every module's backend and SPA", () => {
    for (const directory of Object.values(uiModules)) {
      for (const suffix of ["server/store.mjs", "web/src/App.vue"]) {
        const changed = [`competition/modules/${directory}/${suffix}`];
        const published = imagePlan(build, changed, "Build matrix");
        assert.deepEqual(JSON.parse(published["services-matrix"]).include.map((item) => item.service), ["competition"]);
        const e2e = imagePlan(test, changed, "Plan builds vs pulls");
        assert.equal(e2e.bake_targets, "competition");
        assert.ok(!e2e.pull_std.split(" ").includes("competition"));
      }
    }
  });

  it("rebuilds every application for all shared-code areas and workspace inputs", () => {
    for (const file of ["shared/browser/NavMenu.vue", "shared/server/logger.mjs", "shared/common/access-control.js", "shared/build/vite-config.js", "pnpm-workspace.yaml"]) {
      const published = imagePlan(build, [file], "Build matrix");
      assert.deepEqual(JSON.parse(published["services-matrix"]).include.map((item) => item.service), ["auth", "competition", "email", "course", "calendar", "caddy"]);
      assert.equal(imagePlan(test, [file], "Plan builds vs pulls").bake_targets, "auth,competition,email,course,calendar,caddy-local");
    }
  });
});

it("excludes Docker-ignored Traffic device paths without hiding application or mixed changes", () => {
  const ignored = fs.readFileSync(".dockerignore", "utf8").split(/\r?\n/);
  const device = "competition/modules/traffic/device";
  assert.ok(ignored.includes(device));
  assert.ok(ignored.includes("competition/modules/traffic/assets"));
  for (const [files, expected] of [
    [[device + "/wireless/firmware/src/main.c"], []],
    [[device + "/wired/firmware/src/main.c", "tests/traffic/firmware.test.mjs"], []],
    [[device + "/README", "competition/modules/traffic/lib/wireless-protocol.mjs"], ["competition"]],
    [[device + "/housing/model.scad", "auth/index.mjs"], ["auth"]],
    [[device + "-ui/index.mjs"], ["competition"]],
  ]) {
    const published = imagePlan(build, files, "Build matrix");
    assert.deepEqual(JSON.parse(published["services-matrix"]).include.map(item => item.service), expected);
    assert.equal(imagePlan(test, files, "Plan builds vs pulls").bake_targets, expected.join(","));
  }
});

const standard = ["auth", "competition", "email", "course", "calendar"];
const all = [...standard, "caddy"];

it("provides read access for the pull request classifier and base image lookup", () => {
  const permissions = test.jobs.changes.permissions ?? test.permissions;
  for (const key of ["contents", "pull-requests", "actions"]) assert.equal(permissions[key], "read", key);
});

it("publishes both architectures and tests exactly the affected images", () => {
  const cases = [
    [[], []], [["tests/queue/lookup.test.mjs"], []],
    [["competition/modules/traffic/assets/pcb.png"], []],
    [["competition/modules/traffic/device/.gitignore"], []],
    [["competition/modules/queue/.dockerignore"], ["competition"]],
    [["auth/lib/.gitkeep", "landing/.dockerignore"], ["auth", "caddy"]],
    ...[".dockerignore", "pnpm-lock.yaml", "package.json", "pnpm-workspace.yaml"].map(file => [[file], all]),
    ...["Dockerfile.service", "entrypoint.sh"].map(file => [[file], standard]),
    ...standard.map(service => [[service + "/index.mjs"], [service]]),
    [["landing/Caddyfile"], ["caddy"]], [["email/index.mjs", "landing/routes/files.caddy"], ["email", "caddy"]],
    [[], all, true],
  ];
  for (const [files, expected, manual = false] of cases) {
    const plan = imagePlan(build, files, "Build matrix", manual);
    const services = expected.map(service => service === "caddy" ? { service } : { service, port: servicePort(service) });
    assert.deepEqual(JSON.parse(plan["services-matrix"]).include, services, String(files));
    assert.equal(plan.has_changes, String(expected.length > 0));
    assert.deepEqual(JSON.parse(plan["build-matrix"]).include, services.flatMap(service => [
      { ...service, runner: "ubuntu-latest", platform: "linux/amd64", arch: "amd64" },
      { ...service, runner: "ubuntu-24.04-arm", platform: "linux/arm64", arch: "arm64" },
    ]));
    if (manual) continue;
    const e2e = imagePlan(test, files, "Plan builds vs pulls");
    assert.deepEqual(e2e, {
      bake_targets: expected.map(service => service === "caddy" ? "caddy-local" : service).join(","),
      pull_std: standard.filter(service => !expected.includes(service)).join(" "),
      pull_caddy: String(!expected.includes("caddy")),
    });
  }
});

it("restricts image builds and pulls to each shard's required services", () => {
  const job = test.jobs.e2e;
  const plan = step(job, "shard-plan");
  for (const { services } of job.strategy.matrix.include) {
    const required = services.split(/\s+/);
    assert.ok(required.every(name => standard.includes(name)));
    const changed = ["auth", "calendar"];
    const result = runStep(plan.run, {
      REQUIRED_SERVICES: services, GLOBAL_BAKE_TARGETS: "auth,calendar,caddy-local", PULL_CADDY: "false",
    });
    assert.deepEqual(result, {
      bake_targets: [...required.filter(name => changed.includes(name)), "caddy-local"].join(","),
      pull_std: required.filter(name => !changed.includes(name)).join(" "), pull_caddy: "false",
    });
  }
});
