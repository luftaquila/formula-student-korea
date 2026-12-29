import uiModules from "../../competition/ui-modules.json" with { type: "json" };
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
const { parse } = await import(createRequire(new URL("../../competition/package.json", import.meta.url)).resolve("parse5"));

const requireWeb = createRequire(new URL("../../competition/modules/inspection/web/package.json", import.meta.url));
const { createServer, build } = await import(requireWeb.resolve("vite"));
const { default: vue } = await import(requireWeb.resolve("@vitejs/plugin-vue"));
const root = new URL("../../", import.meta.url).pathname;

function bannerContext(enabled) {
  let notifyTitle;
  const children = [];
  const document = {
    title: "FSK Example",
    documentElement: { classList: { add() {} } },
    head: { appendChild(node) { children.push(node); } },
    createElement() { return {}; },
    querySelector(selector) { return selector === "title" ? {} : null; },
  };
  const context = vm.createContext({
    window: { __TEST_SERVER__: enabled }, document,
    MutationObserver: class {
      constructor(callback) { notifyTitle = callback; }
      observe() {}
    },
  });
  return { context, document, children, notify: () => notifyTitle() };
}

const source = (await readFile(new URL("../../shared/browser/test-banner.js", import.meta.url), "utf8"))
  .replace("export function", "function");

test("test titles retain the warning after navigation without duplicate prefixes", () => {
  const page = bannerContext(true);
  vm.runInContext(`${source}\ninitTestBanner();`, page.context);
  assert.equal(page.document.title, "TEST FSK Example");
  page.document.title = "FSK Next page";
  page.notify();
  page.notify();
  assert.equal(page.document.title, "TEST FSK Next page");
});

test("titles leave the warning glyph to the favicon", () => {
  const page = bannerContext(true);
  vm.runInContext(`${source}\ninitTestBanner();`, page.context);
  assert.doesNotMatch(page.document.title, /⚠️/);
  assert.match(page.children.at(-1).href, /%E2%9A%A0%EF%B8%8F/);
});

test("live pages keep their title and favicon", () => {
  const page = bannerContext(false);
  vm.runInContext(`${source}\ninitTestBanner();`, page.context);
  assert.equal(page.document.title, "FSK Example");
  assert.equal(page.children.length, 0);
});

function assertBootOrder(html, base, visit) {
  const scripts = [];
  function walk(node) {
    if (node.tagName === "script") {
      scripts.push(Object.fromEntries(node.attrs.map(attr => [attr.name, attr.value])));
    }
    for (const child of node.childNodes ?? []) walk(child);
  }
  walk(parse(html));
  const settings = scripts.filter(tag => tag.src?.split("?")[0].endsWith("env-config.js"));
  assert.equal(settings.length, 1);
  const [config] = settings;
  assert.equal(new URL(config.src, "https://example.invalid" + visit).href, "https://example.invalid" + base + "env-config.js");
  // Vite can hoist a module to the head. A parser-blocking classic script
  // still completes before a non-async module runs, even in that order.
  assert.ok(!config.type && !("defer" in config) && !("async" in config));
  const app = scripts.filter(tag => tag.type === "module" && tag.src && !tag.src.endsWith("/@vite/client"));
  assert.equal(app.length, 1);
  assert.ok(!("async" in app[0]));
}

test("runtime settings execute once before the app on nested and public visits", async (t) => {
  for (const service of ["auth", ...Object.keys(uiModules), "course", "calendar", "email", "landing"]) {
    await t.test(service, async () => {
      const base = service === "landing" ? "/" : `/${service}/`;
      const dir = uiModules[service] ? `competition/modules/${uiModules[service]}/web`
        : service === "landing" ? service : `${service}/web`;
      const options = { root: root + dir, logLevel: "silent" };
      const vite = await createServer({
        ...options, server: { middlewareMode: true, hmr: false, watch: null, preTransformRequests: false },
        optimizeDeps: { noDiscovery: true },
      });
      const files = service === "course" ? ["index.html", "public.html"] : ["index.html"];
      try {
        for (const file of files) {
          const html = await readFile(`${options.root}/${file}`, "utf8");
          const dev = await vite.transformIndexHtml("/" + file, html);
          assertBootOrder(dev, "/", file === "public.html" ? "/public" : "/nested/page");
        }
      } finally {
        await vite.close();
      }
      const result = await build({
        ...options,
        // Only the HTML transform is under test. Emit an entry chunk without
        // bundling the entire console or turning Vite's polyfill into a script URL.
        plugins: [{
          name: "html-test-entry", enforce: "pre",
          load(id) { if (id.endsWith("/src/main.js")) return "window.appStarted = true;"; },
        }],
        build: { write: false },
      });
      for (const file of files) {
        const html = result.output.find(asset => asset.fileName === file)?.source;
        assert.ok(html, `missing ${service}/${file}`);
        assertBootOrder(html, base, base + (file === "public.html" ? "public" : "nested/page"));
      }
    });
  }
});

test("standalone notice identifies test screens and is absent on live screens", async () => {
  const server = await createServer({
    root, configFile: false, plugins: [vue()],
    server: { middlewareMode: true, watch: null, preTransformRequests: false },
    optimizeDeps: { noDiscovery: true },
  });
  const previousWindow = globalThis.window;
  try {
    const { default: Notice } = await server.ssrLoadModule("/shared/browser/TestServerNotice.vue");
    globalThis.window = { __TEST_SERVER__: true };
    assert.match(await renderToString(createSSRApp(Notice)), /⚠️ TEST/);
    globalThis.window = { __TEST_SERVER__: false };
    assert.doesNotMatch(await renderToString(createSSRApp(Notice)), /⚠️ TEST/);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    await server.close();
  }
});
