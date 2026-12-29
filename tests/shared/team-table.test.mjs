import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compileScript, parse } from "vue/compiler-sfc";
import { h } from "vue";
import { renderToString } from "vue/server-renderer";
import { adjacentInput, focusAdjacentInput, isGridArrow } from "../../shared/browser/input-grid.js";
import { compareTeamRows, teamLabel, teamMatches, teamRows } from "../../shared/browser/team-table.js";

test("navigation skips shorter rows without wrapping at horizontal or vertical edges", () => {
  const grid = [["a", "b"], [], ["c"], ["d", "e", "f"]];
  assert.equal(adjacentInput(grid, "b", "ArrowDown"), "e");
  assert.equal(adjacentInput(grid, "e", "ArrowUp"), "b");
  assert.equal(adjacentInput(grid, "e", "ArrowLeft"), "d");
  assert.equal(adjacentInput(grid, "e", "ArrowRight"), "f");
  for (const [input, key] of [["a", "ArrowLeft"], ["a", "ArrowUp"], ["f", "ArrowRight"],
    ["f", "ArrowDown"], ["x", "ArrowLeft"], ["e", "Enter"]]) {
    assert.equal(adjacentInput(grid, input, key), null);
  }
  assert.equal(isGridArrow("Enter"), false);
  assert.equal(isGridArrow("ArrowRight"), true);
});

test("table adapters choose eligible controls and skip hidden or read-only inputs", () => {
  const events = [];
  const visible = { getClientRects: () => [{}] };
  const next = { ...visible, focus: () => events.push("focus"), select: () => events.push("select") };
  const controls = [visible, { ...visible, readOnly: true }, { getClientRects: () => [] }, next];
  const rows = [{ querySelectorAll: selector => selector === "input:enabled" ? controls : [] }];
  focusAdjacentInput(rows, visible, "ArrowRight", "input:enabled");
  assert.deepEqual(events, ["focus", "select"]);
});

test("team lookup keeps number, school and team searches separate and sorts by the requested column", () => {
  const entries = {
    21: { team: "Korea", univ: "서울대학교", type: "EV" },
    2: { team: "korea", univ: "서울대학교", type: "CV" },
    8: { team: "Eight", univ: "School" },
  };
  const rows = teamRows(entries);
  const numbers = query => rows.filter(teamMatches(query)).map(entry => entry.num);
  assert.deepEqual(numbers("학교"), [2, 21]);
  assert.deepEqual(numbers("2"), [2, 21]);
  assert.deepEqual(numbers("KOREA"), [2, 21]);
  assert.deepEqual(numbers("학교 korea"), []);
  assert.equal(teamLabel(entries[21]), "서울대학교 Korea");
  assert.equal(compareTeamRows(rows[0], rows[2], "team", "desc"), 0);
  assert.deepEqual(rows.toSorted((a, b) => compareTeamRows(a, b, "type", "desc")).map(e => e.num), [21, 2, 8]);
  assert.equal(compareTeamRows({ team_num: 21 }, { team_num: 8 }, "num", "desc", entries), -1);
  assert.equal(compareTeamRows({ team_num: 99 }, { team_num: 8 }, "team", "asc", entries), -1);
});

test("compact team cell renders long, escaped text once, with or without a type", async () => {
  const file = new URL("../../shared/browser/TeamSummary.vue", import.meta.url);
  const { descriptor } = parse(readFileSync(file, "utf8"), { filename: file.pathname });
  const code = compileScript(descriptor, { id: "team-summary", inlineTemplate: true }).content
    .replace(/from ["']vue["']/g, `from ${JSON.stringify(import.meta.resolve("vue"))}`);
  const { default: component } = await import(`data:text/javascript,${encodeURIComponent(code)}`);
  for (const type of [undefined, "EV"]) {
    const entry = { type, univ: "한국자동차공학기술대학교", team: "A<B" };
    const html = await renderToString(h(component, { number: 77, entry, color: "green" }));
    assert.equal(html.split(entry.univ).length, 2);
    assert.equal(html.split("A&lt;B").length, 2);
    const text = html.replace(/<[^>]*>/g, " ");
    assert.equal(text.includes("EV"), !!type);
    assert.equal(text.split("77").length, 2);
  }
});
