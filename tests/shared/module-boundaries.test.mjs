import { it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { posix as path } from "node:path";
import { isBuiltin } from "node:module";
import { babelParse, compileStyle, parse as parseSfc } from "vue/compiler-sfc";

const sharedAreas = {
  browser: ["browser", "common"],
  server: ["server", "common"],
  common: ["common"],
  build: ["build", "common"],
};

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(directory, entry.name);
    if (!entry.isDirectory()) return /\.(?:m?js|vue|css)$/.test(file) ? [file] : [];
    if (["node_modules", "dist", "device", "data", "public"].includes(entry.name)) return [];
    return sourceFiles(file);
  });
}

function scriptDependencies(source) {
  const ast = babelParse(source, { sourceType: "module", createImportExpressions: true });
  const dependencies = [];
  function visit(node) {
    if (!node || typeof node !== "object") return;
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration", "ImportExpression"].includes(node.type)) {
      if (node.source?.type === "StringLiteral") dependencies.push(node.source.value);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  }
  visit(ast.program);
  return dependencies;
}

function styleDependencies(filename, source) {
  const { rawResult, errors } = compileStyle({ filename, source, id: "boundary" });
  assert.deepEqual(errors, [], filename);
  const imports = [];
  rawResult.root.walkAtRules("import", rule => {
    const target = /^(?:url\(\s*)?(?:"([^"]+)"|'([^']+)'|([^\s)]+))/.exec(rule.params);
    if (target) imports.push(target[1] ?? target[2] ?? target[3]);
  });
  return imports;
}

function dependencies(filename, text) {
  if (filename.endsWith(".css")) return styleDependencies(filename, text);
  if (!filename.endsWith(".vue")) return scriptDependencies(text);
  const { descriptor, errors } = parseSfc(text, { filename });
  assert.deepEqual(errors, [], filename);
  const scripts = [descriptor.script, descriptor.scriptSetup].filter(Boolean);
  return [
    ...scripts.flatMap(block => block.src ? [block.src] : scriptDependencies(block.content)),
    ...descriptor.styles.flatMap(block => block.src ? [block.src] : styleDependencies(filename, block.content)),
  ];
}

function resolveDependency(file, specifier) {
  const [id] = specifier.split(/[?#]/);
  if (id.startsWith(".")) return path.join(path.dirname(file), id);
  if (id.startsWith("@shared/")) return path.join("shared", id.slice(8));
  if (id.startsWith("@lib/")) {
    assert.ok(file.startsWith("competition/modules/traffic/web/"), `unconfigured @lib alias in ${file}`);
    return path.join("competition/modules/traffic/lib", id.slice(5));
  }
  if (id.startsWith("/")) return path.normalize(id.slice(1));
  return null;
}

function check(file, text) {
  const [root, area, domain, section] = file.split("/");
  const browser = root === "shared" ? area === "browser" : section === "web" && !file.endsWith("/vite.config.js");
  for (const dependency of dependencies(file, text)) {
    const target = resolveDependency(file, dependency);
    const why = `${file} must not depend on ${dependency}`;
    if (target === null) {
      if (browser) assert.ok(!isBuiltin(dependency), why);
      assert.ok(root !== "shared" || area !== "common", why);
      continue;
    }
    const [targetRoot, targetArea, targetDomain, targetSection] = target.split("/");
    if (root === "shared") {
      assert.ok(targetRoot === "shared" && sharedAreas[area].includes(targetArea), why);
    } else if (targetRoot === "shared") {
      const runtime = browser ? "browser" : file.endsWith("/vite.config.js") ? "build" : "server";
      assert.ok(sharedAreas[runtime].includes(targetArea), why);
    } else {
      assert.equal(targetRoot, "competition", why);
      if (targetArea === "modules") {
        if (file === "competition/index.mjs") {
          assert.equal(targetSection, "index.mjs", why);
        } else {
          assert.ok(area === "modules" && domain === targetDomain, why);
          if (browser) assert.ok(["lib", "web"].includes(targetSection), why);
          else if (section !== "web") assert.notEqual(targetSection, "web", why);
        }
      } else if (area === "modules") {
        assert.ok(!browser && targetArea === "lib", why);
      }
    }
  }
}

it("shared code respects its browser, server, common, and build boundaries", () => {
  for (const area of Object.keys(sharedAreas)) {
    for (const file of sourceFiles("shared/" + area)) check(file, fs.readFileSync(file, "utf8"));
  }
});

it("Competition assembles domains at the host and keeps routes and views inside their module", () => {
  for (const file of ["competition/index.mjs", ...sourceFiles("competition/lib"), ...sourceFiles("competition/modules")]) {
    check(file, fs.readFileSync(file, "utf8"));
  }
});

it("resolves relative, alias, re-export, dynamic and SFC imports before applying boundaries", () => {
  const server = "competition/modules/score/server/index.mjs";
  const view = "competition/modules/traffic/web/src/App.vue";
  check(server, 'import { TeamStore } from "../../../lib/team-store.mjs"');
  check(view, '<script setup>import "@lib/event-timing.mjs"</script><style>@import "@shared/browser/styles/base.css";</style>');
  check("competition/index.mjs", 'export * from "./modules/traffic/index.mjs"');
  for (const [file, source] of [
    [server, 'export { data } from "../../teams/server/routes/team.mjs"'],
    [server, 'export * from "../../inspection/server/danger.js"'],
    [view, '<script>import "../../../queue/web/src/App.vue"</script>'],
    [view, '<script setup>const load = () => import("@lib/../../queue/web/src/App.vue")</script>'],
    [view, '<script setup>import "@shared/server/services.mjs"</script>'],
    [view, '<template><div/></template><style>@import url("../../../score/web/src/styles/main.css");</style>'],
    [view, '<template><div/></template><style src="@lib/../../score/web/src/styles/main.css"/>'],
    ["shared/browser/test.js", 'import("@shared/../auth/index.mjs")'],
    ["shared/common/test.js", 'import "node:fs"'],
    ["competition/index.mjs", 'import "./modules/queue/server/routes/queue.mjs"'],
  ]) assert.throws(() => check(file, source), /must not depend/);
});
