// Run with the packaged Caddy executable or "node tests/landing/caddy-contract.mjs".
// Isolated loopback upstreams exercise the actual Caddyfile without a cluster.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const source = path.resolve(process.argv[2] || "landing");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fsk-caddy-"));
const uis = ["entry", "queue", "registration", "inspection", "traffic", "score", "documents"];
const servers = [];
const secret = "local-contract-test";
const headers = { "X-Internal-Service": "discard", Authuser: "discard", "X-Forwarded-User": "discard" };

async function serve(handler) {
  const server = http.createServer(handler);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "127.0.0.1:" + server.address().port;
}

async function exercise(files) {
  let status = 200, identity = "official@example.test";
  const checks = [], deliveries = [];
  const proxy = name => serve((req, res) => {
    if (name === "auth" && req.url === "/api/forward-auth?permission=files.access") {
      checks.push(req.headers);
      if (identity) res.setHeader("X-Forwarded-User", identity);
      res.writeHead(status).end();
      return;
    }
    const data = { name, url: req.url, headers: req.headers, method: req.method };
    if (name === "filebrowser") deliveries.push(data);
    res.setHeader("Content-Type", req.url.endsWith("/events") ? "text/event-stream" : "application/json");
    res.end(JSON.stringify(data));
  });
  const upstreams = {
    "auth:9100": await proxy("auth"), "filebrowser:8080": await proxy("filebrowser"),
    "competition:9200": await proxy("competition"),
  };
  const address = await serve();
  await new Promise(resolve => servers.at(-1).close(resolve));
  const routes = path.join(dir, "routes");
  fs.mkdirSync(routes, { recursive: true });
  const rewrite = text => text.replaceAll(/competition:9200|auth:9100|filebrowser:8080/g, match => upstreams[match]);
  if (files) fs.writeFileSync(path.join(routes, "files.caddy"), rewrite(fs.readFileSync(path.join(source, "routes/files.caddy"), "utf8")));
  fs.writeFileSync(path.join(dir, "index.html"), "landing");
  const config = path.join(dir, "Caddyfile");
  fs.writeFileSync(config, rewrite(fs.readFileSync(path.join(source, "Caddyfile"), "utf8"))
    .replace("{", "{\n\tadmin off\n\tpersist_config off\n\tauto_https off")
    .replace(":9000 {", `http://${address} {\n\tbind 127.0.0.1`)
    .replace("/etc/caddy/routes.d", routes).replace("/srv/landing", dir));
  const child = spawn("caddy", ["run", "--config", config, "--adapter", "caddyfile"], {
    env: { PATH: process.env.PATH, HOME: dir, INTERNAL_SECRET: secret },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let log = "";
  child.stderr.on("data", data => { log += data; });
  const exit = once(child, "exit");
  try {
    const get = (route, method = "GET") => fetch("http://" + address + route,
      { headers, method, redirect: "manual", signal: AbortSignal.timeout(3000) });
    const ready = Promise.withResolvers();
    child.stderr.on("data", () => { if (log.includes("serving initial configuration")) ready.resolve(); });
    await Promise.race([ready.promise, exit.then(() => { throw new Error(log); }),
      new Promise((_, reject) => AbortSignal.timeout(5000).addEventListener("abort", () => reject(new Error(log))))]);
    if (!files) {
      await get("/files/");
      assert.equal(checks.length + deliveries.length, 0);
      return;
    }
    for (const ui of uis) assert.equal((await get("/" + ui)).headers.get("location"), "/" + ui + "/");
    const paths = [...uis.map(ui => "/" + ui + "/deep/link?year=2026"),
      "/competition/api/v1/teams", "/competition/api/v1/queue/events", "/auth/api/session"];
    for (const route of paths) {
      const response = await get(route);
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.equal(data.name, route.startsWith("/auth/") ? "auth" : "competition");
      assert.equal(data.url, route.replace(/^\/auth\//, "/"));
      assert.equal(data.headers["x-internal-service"], undefined);
      assert.equal(data.headers.authuser, undefined);
    }
    for (const [code, location] of [[401, "/auth/api/login?redirect=/files/example"], [403, "/"]]) {
      status = code;
      const response = await get("/files/example");
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("location"), location);
    }
    assert.equal(deliveries.length, 0);
    status = 200;
    for (identity of ["official@example.test", "admin@example.test"]) {
      const response = await get("/files/example", "POST");
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.equal(data.name, "filebrowser");
      assert.equal(data.url, "/files/example");
      assert.equal(data.method, "POST");
      assert.equal(data.headers["x-forward-auth-key"], undefined);
      assert.equal(data.headers["x-forwarded-user"], identity);
      assert.equal(data.headers["x-internal-service"], undefined);
      assert.equal(data.headers.authuser, undefined);
    }
    assert.equal(deliveries.length, 2);
    assert.equal(checks.length, 4);
    for (const check of checks) {
      assert.equal(check["x-forward-auth-key"], secret);
      for (const key of ["x-internal-service", "authuser", "x-forwarded-user"]) assert.equal(check[key], undefined);
    }
    for ([status, identity] of [[201, "invalid"], [204, "invalid"], [503, "invalid"], [200, null], [200, " "]]) {
      const response = await get("/files/private");
      assert.equal(deliveries.length, 2, `unexpected Auth ${status} reached FileBrowser`);
      assert.ok(response.status >= 500);
    }
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    await exit;
  }
}

try {
  await exercise(false);
  await exercise(true);
  console.log("Caddy UI, API, stream and Files contracts passed");
} finally {
  for (const server of servers) server.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
