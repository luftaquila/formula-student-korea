import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import picomatch from "picomatch";
import { parse } from "yaml";

export const readYaml = file => parse(fs.readFileSync(file, "utf8"));

export function step(job, name) {
  const matches = job.steps.filter(s => s.id === name || s.name === name);
  assert.equal(matches.length, 1, `expected one workflow step named ${name}`);
  return matches[0];
}

export function runStep(command, env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fsk-workflow-"));
  const output = path.join(dir, "outputs");
  try {
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", command], {
      cwd: dir, encoding: "utf8", timeout: 10_000,
      env: { PATH: process.env.PATH, HOME: dir, GITHUB_OUTPUT: output, ...env },
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    return Object.fromEntries(fs.readFileSync(output, "utf8").trim().split("\n")
      .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function imageInputs(paths, manual) {
  const action = readYaml(".github/actions/image-inputs/action.yml");
  const filter = step(action.runs, "filter");
  assert.equal(filter.uses, "dorny/paths-filter@v4");
  assert.equal(filter.with["predicate-quantifier"], "every");
  assert.equal(filter.if, "github.event_name != 'workflow_dispatch'");
  const rules = parse(filter.with.filters);
  // paths-filter evaluates all patterns against one filename, including dotfiles.
  const matches = Object.keys(rules).filter(key => {
    const predicates = rules[key].map(pattern => picomatch(pattern, { dot: true }));
    return paths.some(file => predicates.every(matchesFile => matchesFile(file)));
  });
  const classify = step(action.runs, "classify");
  assert.equal(classify.env.MATCHES, "${{ steps.filter.outputs.changes }}");
  assert.equal(classify.env.DISPATCH, "${{ github.event_name == 'workflow_dispatch' }}");
  assert.equal(action.outputs.images.value, "${{ steps.classify.outputs.images }}");
  return runStep(classify.run, { MATCHES: manual ? "" : JSON.stringify(matches), DISPATCH: String(manual) }).images;
}

export function imagePlan(workflow, paths, name, manual = false) {
  const job = workflow.jobs.changes;
  const inputs = step(job, "inputs");
  assert.equal(inputs.uses, "./.github/actions/image-inputs");
  const plan = step(job, name);
  assert.equal(plan.env.IMAGES, "${{ steps.inputs.outputs.images }}");
  return runStep(plan.run, { IMAGES: imageInputs(paths, manual) });
}

export function shardSpecs(shards, files) {
  const projects = new Map();
  for (const file of files) {
    const name = file.split("/")[2];
    if (!projects.has(name)) projects.set(name, []);
    projects.get(name).push(file);
  }
  const planned = [];
  for (const { projects: command, shard } of shards) {
    const args = command.trim().split(/\s+/);
    const selected = args.filter(arg => arg.startsWith("--project=")).map(arg => arg.split("=")[1]);
    const specs = args.filter(arg => !arg.startsWith("--project="));
    assert.ok(selected.length, shard);
    for (const project of selected) {
      assert.ok(projects.has(project), `unknown project ${project}`);
      if (!specs.length) planned.push(...projects.get(project));
    }
    for (const file of specs) {
      assert.ok(selected.includes(file.split("/")[2]), `${shard}: ${file}`);
      planned.push(file);
    }
  }
  return planned.sort();
}
