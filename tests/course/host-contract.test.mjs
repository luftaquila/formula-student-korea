import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createCourseAccess } from "../../course/server/services/access.mjs";
import viteConfig from "../../course/web/vite.config.js";

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8");
const course = createRequire(new URL("../../course/package.json", import.meta.url));
const { COURSE_ROUTES } = await import(pathToFileURL(course.resolve("fsk-coursekeeper/service/routes.mjs")));
const spec = root => JSON.parse(read(root + "/package.json")).dependencies["fsk-coursekeeper"];

function pinnedVersion(server, web) {
  assert.equal(server, web, "Course and its console must pin the same package");
  const match = /^github:luftaquila\/fsk-coursekeeper#(v\d+\.\d+\.\d+)&path:\/course$/.exec(server);
  assert.ok(match, "a tagged /course dependency is required");
  return match[1];
}

test("Course and the console resolve the same release and display the pinned version", () => {
  const server = spec("course");
  const web = spec("course/web");
  const version = pinnedVersion(server, web);
  const consoleHost = createRequire(new URL("../../course/web/package.json", import.meta.url));
  for (const resolveFrom of [course, consoleHost]) {
    const installed = resolveFrom("fsk-coursekeeper/package.json");
    assert.equal("v" + installed.version, version);
    assert.equal(installed.repository.directory, "course");
  }
  const built = viteConfig({ mode: "production" });
  assert.equal(JSON.parse(built.define["import.meta.env.VITE_COURSEKEEPER_VERSION"]), version);
  assert.throws(() => pinnedVersion(server, web.replace(version, version + "1")));
  assert.throws(() => pinnedVersion(server, web.replace(":/course", ":/console")));
});

// The host adds these four REST routes. Ignore the names of path parameters,
// which are local to each handler. Every other documented route must be supplied
// once by the package and every supplied route must have a documented grant.
const host = [
  "GET /api/public/courses", "GET /api/public/courses/:id",
  "PATCH /api/courses/:id/publication", "GET /api/devices",
];
const key = (method, path) => method + " " + path.replace(/:\w+/g, ":id");
const section = read("docs/api.md").split(/^## Course Service\b/m)[1].split(/^## /m)[0];
const documented = section.split("\n").flatMap(line => {
  const [, method, route, grant] = line.split("|").map(field => field.trim().replaceAll("`", ""));
  return route?.startsWith("/api/") ? [{ method, path: route, grant }] : [];
});

function compareRoutes(routes) {
  const supplied = routes.map(route => key(route.method, route.path));
  assert.deepEqual([...supplied, ...host].sort(), documented.map(r => key(r.method, r.path)).sort());
  assert.equal(new Set([...supplied, ...host]).size, documented.length);
}

test("the Course package cannot silently add, remove, or duplicate a protected endpoint", () => {
  compareRoutes(COURSE_ROUTES);
  assert.throws(() => compareRoutes([...COURSE_ROUTES, { method: "POST", path: "/api/new" }]));
  assert.throws(() => compareRoutes(COURSE_ROUTES.slice(1)));
  assert.throws(() => compareRoutes([...COURSE_ROUTES, COURSE_ROUTES[0]]));
});

test("Course authorization matches the complete HTTP contract including variants accepted by Express", () => {
  const { roleFn } = createCourseAccess();
  for (const { method, path, grant } of documented) {
    const endpoint = path.replace(/:\w+/g, "1a");
    const expected = grant === "public" ? null : { permission: grant };
    if (grant === "public") assert.ok(host.includes(key(method, path)));
    for (const verb of method === "GET" ? ["GET", "HEAD"] : [method]) {
      for (const url of [endpoint, endpoint.toUpperCase() + "/"]) {
        assert.deepEqual(roleFn({ method: verb, path: url }), expected, verb + " " + url);
      }
    }
  }
  assert.deepEqual(roleFn({ method: "GET", path: "/api/events" }), { permission: "course.operate" });
});
