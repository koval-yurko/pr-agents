import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { checkDiagram, crosses, diagramFiles, modelXml } from "./check-diagrams.ts";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "&#xa;");
const BOX = "rounded=1;html=0;whiteSpace=wrap;fillColor=#438DD5;";

type Box = { id: string; label: string; x: number; y: number; w?: number; h?: number; style?: string };
type Arrow = { src: string; dst: string; label: string; exit: [number, number]; entry: [number, number]; points?: [number, number][]; style?: string };

function model(boxes: Box[], arrows: Arrow[], legend = true): string {
  const cells = boxes.map((b) => `<mxCell id="${b.id}" value="${esc(b.label)}" style="${b.style ?? BOX}" vertex="1" parent="1"><mxGeometry x="${b.x}" y="${b.y}" width="${b.w ?? 100}" height="${b.h ?? 60}" as="geometry"/></mxCell>`);
  arrows.forEach((a, i) => {
    const pts = a.points ? `<Array as="points">${a.points.map(([x, y]) => `<mxPoint x="${x}" y="${y}"/>`).join("")}</Array>` : "";
    cells.push(`<mxCell id="e${i}" value="${esc(a.label)}" style="${a.style ?? "html=0;"}exitX=${a.exit[0]};exitY=${a.exit[1]};entryX=${a.entry[0]};entryY=${a.entry[1]};" edge="1" parent="1" source="${a.src}" target="${a.dst}"><mxGeometry relative="1" as="geometry">${pts}</mxGeometry></mxCell>`);
  });
  if (legend) cells.push(`<mxCell id="lg" value="Legend" style="swimlane;html=0;" vertex="1" parent="1"><mxGeometry x="900" y="0" width="240" height="80" as="geometry"/></mxCell>`,
    `<mxCell id="lg0" value="Container" style="${BOX}" vertex="1" parent="lg"><mxGeometry x="0" y="30" width="240" height="36" as="geometry"/></mxCell>`);
  return `<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join("")}</root></mxGraphModel>`;
}
const svg = (xml: string) => `<svg xmlns="http://www.w3.org/2000/svg" content="${esc(`<mxfile><diagram name="Page-1" id="p">${xml}</diagram></mxfile>`)}"></svg>`;
const check = (xml: string) => checkDiagram(svg(xml), 1000);

// A at the left, B at the right of A, C below A
const a: Box = { id: "a", label: "A\n[Container: x]", x: 0, y: 0 };
const b: Box = { id: "b", label: "B\n[Container: x]", x: 300, y: 0 };
const c: Box = { id: "c", label: "C\n[Container: x]", x: 0, y: 200 };
const ab: Arrow = { src: "a", dst: "b", label: "Sends", exit: [1, 0.5], entry: [0, 0.5] };

test("a diagram that follows the rules passes", () => {
  assert.deepEqual(check(model([a, b, c], [ab, { src: "a", dst: "c", label: "Reads", exit: [0.5, 1], entry: [0.5, 0] }])), []);
});

test("crossing arrows, an arrow through a box and a missing label are found", () => {
  const d: Box = { id: "d", label: "D\n[Container: x]", x: 150, y: -150 };
  const e: Box = { id: "e", label: "E\n[Container: x]", x: 150, y: 150 };
  // d -> e runs down at x = 200 and crosses a -> b at y = 30
  const errs = check(model([a, b, d, e], [ab, { src: "d", dst: "e", label: "", exit: [0.5, 1], entry: [0.5, 0] }]));
  assert.ok(errs.some((m) => /"A" -> "B" and arrow "D" -> "E" cross/.test(m)), errs.join("\n"));
  assert.ok(errs.some((m) => /"D" -> "E" has no label/.test(m)));
  const through = check(model([a, b, { ...c, x: 150, y: 0 }], [ab]));
  assert.ok(through.some((m) => /"A" -> "B" crosses box "C"/.test(m)), through.join("\n"));
});

test("a label that is wider than its arrow is found", () => {
  const errs = check(model([a, { ...b, x: 150 }], [{ ...ab, label: "A much too long label" }]));
  assert.ok(errs.some((m) => /needs 146 px, the arrow is 50 px long/.test(m)), errs.join("\n"));
});

test("bends, slanted parts and loose arrows are found", () => {
  const bends = check(model([a, { ...b, y: 300 }], [{ ...ab, exit: [1, 0.5], entry: [0, 0.5], points: [[150, 30], [150, 100], [200, 100], [200, 330]] }]));
  assert.ok(bends.some((m) => /4 bends, the limit is 2/.test(m)), bends.join("\n"));
  const slanted = check(model([a, { ...b, y: 300 }], [ab]));
  assert.ok(slanted.some((m) => /not straight/.test(m)));
  const loose = check(model([a, b], [ab]).replace(/exitX=[^;]*;exitY=[^;]*;/, ""));
  assert.ok(loose.some((m) => /fixed connection point/.test(m)), loose.join("\n"));
});

test("box rules: type, colour, count, legend, HTML labels", () => {
  const errs = check(model([{ ...a, label: "A" }, { ...b, style: "rounded=1;html=1;fillColor=#ff0000;" }], [ab], false));
  for (const re of [/box "A" has no type/, /box "B" has the colour #ff0000/, /no container with the label "Legend"/, /shape "B" uses an HTML label/]) {
    assert.ok(errs.some((m) => re.test(m)), `${re}\n${errs.join("\n")}`);
  }
  const many = Array.from({ length: 13 }, (_, i): Box => ({ id: `b${i}`, label: `B${i}\n[Container: x]`, x: i * 150, y: 0 }));
  assert.ok(check(model(many, [])).some((m) => /13 boxes, the limit is 12/.test(m)));
  const boundary = check(model([a, { id: "n", label: "Node", x: -20, y: -20, w: 200, h: 120, style: "fillColor=none;dashed=1;html=0;" }], []));
  assert.ok(boundary.some((m) => /legend does not explain it/.test(m)), boundary.join("\n"));
});

test("file rules: size, PNG images, no embedded source", () => {
  assert.ok(checkDiagram(svg(model([a], [])), 70 * 1024).some((m) => /70 KB, the limit is 60 KB/.test(m)));
  assert.ok(checkDiagram(svg(model([a], [])).replace("</svg>", '<image href="data:image/png;base64,x"/></svg>'), 1000).some((m) => /PNG images/.test(m)));
  assert.deepEqual(checkDiagram("<svg></svg>", 10), ["export: no embedded draw.io source (export with -e)"]);
});

test("a compressed diagram is read like a plain one", () => {
  const xml = model([a, b], [ab]);
  const packed = deflateRawSync(Buffer.from(encodeURIComponent(xml), "latin1")).toString("base64");
  const file = `<svg content="${esc(`<mxfile><diagram id="p">${packed}</diagram></mxfile>`)}"></svg>`;
  assert.equal(modelXml(file), xml);
  assert.deepEqual(checkDiagram(file, 1000), []);
});

test("crosses: end points that touch do not count, overlap on 1 line does", () => {
  assert.equal(crosses([[0, 0], [10, 0]], [[10, 0], [10, 10]]), false);
  assert.equal(crosses([[0, 5], [10, 5]], [[5, 0], [5, 10]]), true);
  assert.equal(crosses([[0, 0], [10, 0]], [[5, 0], [20, 0]]), true);
});

test("every diagram in docs/ follows the rules", () => {
  const files = diagramFiles();
  assert.ok(files.length > 0);
  for (const f of files) assert.deepEqual(checkDiagram(readFileSync(f, "utf8"), statSync(f).size), [], f);
});
