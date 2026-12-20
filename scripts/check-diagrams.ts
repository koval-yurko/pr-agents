/**
 * Checks the draw.io diagrams of docs/ against the diagram rules of
 * docs/superpowers/plans/2026-12-20-documentation-delivery.md (section "Diagram rules").
 * Run: node scripts/check-diagrams.ts [files...]. Without files it checks every docs/**\/*.drawio.svg.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

const MAX_BOXES = 12;
const MAX_KB = 60;
const MAX_BENDS = 2;
const MIN_SEGMENT = 20;
/** 11 px Helvetica, measured on the renders: about 6 px for each character, plus 20 px of margin. */
const labelWidth = (label: string) => label.length * 6 + 20;
const PALETTE = new Set(["#08427B", "#1168BD", "#438DD5", "#85BBF0", "#8C8C8C", "#C0504D"].map((c) => c.toLowerCase()));

type Point = [number, number];
type Rect = { x: number; y: number; w: number; h: number };
type Cell = { id: string; parent: string; value: string; style: Map<string, string>; vertex: boolean; edge: boolean; source?: string; target?: string; geo: Rect; points: Point[] };

const decode = (s: string) =>
  s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

const attrs = (tag: string) => new Map([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map((m) => [m[1], decode(m[2])]));

/** The mxGraphModel XML inside the `content` attribute of a draw.io SVG. The diagram text may be compressed. */
export function modelXml(svg: string): string {
  const content = svg.match(/<svg[^>]*\scontent="([^"]*)"/)?.[1];
  if (content === undefined) throw new Error("no embedded draw.io source (export with -e)");
  const mxfile = decode(content);
  const diagrams = [...mxfile.matchAll(/<diagram\b[^>]*>([\s\S]*?)<\/diagram>/g)];
  if (diagrams.length !== 1) throw new Error(`${diagrams.length} pages, a diagram file has 1 page`);
  const body = diagrams[0][1].trim();
  if (body.startsWith("<")) return body;
  return decodeURIComponent(inflateRawSync(Buffer.from(body, "base64")).toString("latin1"));
}

export function parseCells(xml: string): Cell[] {
  const cells: Cell[] = [];
  for (const m of xml.matchAll(/<mxCell\b([^>]*?)(\/>|>([\s\S]*?)<\/mxCell>)/g)) {
    const a = attrs(m[1]);
    const inner = m[3] ?? "";
    const g = attrs(inner.match(/<mxGeometry\b[^>]*>/)?.[0] ?? "");
    const style = new Map<string, string>();
    for (const part of (a.get("style") ?? "").split(";").filter(Boolean)) {
      const i = part.indexOf("=");
      i < 0 ? style.set(part, "") : style.set(part.slice(0, i), part.slice(i + 1));
    }
    const points = [...(inner.match(/<Array as="points">([\s\S]*?)<\/Array>/)?.[1] ?? "").matchAll(/<mxPoint\b[^>]*>/g)]
      .map((p) => attrs(p[0])).map((p): Point => [Number(p.get("x") ?? 0), Number(p.get("y") ?? 0)]);
    cells.push({
      id: a.get("id")!, parent: a.get("parent") ?? "", value: a.get("value") ?? "", style,
      vertex: a.get("vertex") === "1", edge: a.get("edge") === "1", source: a.get("source"), target: a.get("target"),
      geo: { x: Number(g.get("x") ?? 0), y: Number(g.get("y") ?? 0), w: Number(g.get("width") ?? 0), h: Number(g.get("height") ?? 0) },
      points,
    });
  }
  return cells;
}

const isNote = (c: Cell) => c.style.has("text");
const isBoundary = (c: Cell) => c.style.get("fillColor") === "none" && c.style.get("dashed") === "1";
const name = (c: Cell) => `"${c.value.split("\n")[0]}"`;

/** All broken rules of 1 diagram, as messages. `bytes` is the size of the SVG file. */
export function checkDiagram(svg: string, bytes: number): string[] {
  const errors: string[] = [];
  if (bytes > MAX_KB * 1024) errors.push(`export: the SVG is ${Math.round(bytes / 1024)} KB, the limit is ${MAX_KB} KB (export with --embed-svg-fonts false)`);
  if (svg.includes("data:image/png")) errors.push("labels: the SVG holds PNG images, use plain-text labels (html=0)");
  let cells: Cell[];
  try { cells = parseCells(modelXml(svg)); } catch (e) { return [...errors, `export: ${(e as Error).message}`]; }

  const byId = new Map(cells.map((c) => [c.id, c]));
  const legend = cells.find((c) => c.vertex && c.value.trim() === "Legend");
  if (!legend) errors.push('legend: no container with the label "Legend"');
  const inside = (c: Cell, anc: Cell): boolean => { for (let p = byId.get(c.parent); p; p = byId.get(p.parent)) if (p === anc) return true; return false; };
  const abs = (c: Cell): Rect => {
    let { x, y } = c.geo;
    for (let p = byId.get(c.parent); p?.vertex; p = byId.get(p.parent)) { x += p.geo.x; y += p.geo.y; }
    return { x, y, w: c.geo.w, h: c.geo.h };
  };
  const edgeLabel = (c: Cell) => byId.get(c.parent)?.edge === true;
  const shapes = cells.filter((c) => c.vertex && c !== legend && !(legend && inside(c, legend)) && !edgeLabel(c));
  const boxes = shapes.filter((c) => !isNote(c) && !isBoundary(c));
  const legendItems = legend ? cells.filter((c) => c.vertex && inside(c, legend)) : [];

  for (const c of cells) if (c.style.get("html") === "1" && !(legend && inside(c, legend))) errors.push(`labels: ${c.edge ? "arrow" : "shape"} ${name(c) === '""' ? c.id : name(c)} uses an HTML label (html=1)`);
  if (boxes.length > MAX_BOXES) errors.push(`boxes: ${boxes.length} boxes, the limit is ${MAX_BOXES}; split the diagram`);
  for (const b of boxes) {
    if (!/\[[^\]]+\]/.test(b.value)) errors.push(`boxes: box ${name(b)} has no type in brackets`);
    const fill = b.style.get("fillColor")?.toLowerCase();
    if (!fill || !PALETTE.has(fill)) errors.push(`colours: box ${name(b)} has the colour ${fill ?? "none"}, use a colour of the list`);
  }
  if (legend && shapes.some(isBoundary) && !legendItems.some(isBoundary)) errors.push("legend: the diagram has a dashed boundary, the legend does not explain it");
  if (legend) for (const b of boxes) {
    const fill = b.style.get("fillColor")?.toLowerCase();
    if (fill && !legendItems.some((l) => l.style.get("fillColor")?.toLowerCase() === fill)) errors.push(`legend: the colour ${fill} of box ${name(b)} is not in the legend`);
  }

  const paths: { label: string; segs: [Point, Point][]; ends: [string, string] }[] = [];
  for (const e of cells.filter((c) => c.edge)) {
    const src = e.source && byId.get(e.source), dst = e.target && byId.get(e.target);
    const label = [e.value, ...cells.filter((c) => c.parent === e.id).map((c) => c.value)].join(" ").trim();
    const what = src && dst ? `arrow ${name(src)} -> ${name(dst)}` : `arrow ${e.id}`;
    if (!src || !dst) { errors.push(`arrows: ${what} is not connected to 2 shapes`); continue; }
    if (!label) errors.push(`arrows: ${what} has no label`);
    const port = (c: Cell, k: "exit" | "entry"): Point | undefined => {
      const fx = e.style.get(`${k}X`), fy = e.style.get(`${k}Y`);
      if (fx === undefined || fy === undefined) return undefined;
      const r = abs(c);
      // whole pixels: the stored fractions have 4 decimals, so a straight arrow can be off by less than 1 px
      return [Math.round(r.x + Number(fx) * r.w + Number(e.style.get(`${k}Dx`) ?? 0)), Math.round(r.y + Number(fy) * r.h + Number(e.style.get(`${k}Dy`) ?? 0))];
    };
    const a = port(src, "exit"), b = port(dst, "entry");
    if (!a || !b) { errors.push(`arrows: ${what} must start and end at a fixed connection point of its boxes`); continue; }
    const pts = [a, ...e.points, b];
    const segs = pts.slice(1).map((p, i): [Point, Point] => [pts[i], p]);
    if (segs.some(([p, q]) => p[0] !== q[0] && p[1] !== q[1])) { errors.push(`arrows: ${what} has a part that is not straight; add points so that each part is horizontal or vertical`); continue; }
    if (pts.length - 2 > MAX_BENDS) errors.push(`arrows: ${what} has ${pts.length - 2} bends, the limit is ${MAX_BENDS}`);
    if (segs.some(([p, q]) => Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) < MIN_SEGMENT)) errors.push(`arrows: ${what} has a part shorter than ${MIN_SEGMENT} px, the arrow head has no room`);
    if (segs.length === 1 && segs[0][0][1] === segs[0][1][1] && label) {
      const gap = Math.abs(segs[0][0][0] - segs[0][1][0]);
      if (gap < labelWidth(label)) errors.push(`arrows: the label of ${what} needs ${labelWidth(label)} px, the arrow is ${gap} px long`);
    }
    for (const box of boxes) if (box !== src && box !== dst && segs.some((s) => hitsBox(s, abs(box)))) errors.push(`arrows: ${what} crosses box ${name(box)}`);
    paths.push({ label: what, segs, ends: [src.id, dst.id] });
  }
  for (let i = 0; i < paths.length; i++) for (let j = i + 1; j < paths.length; j++) {
    if (paths[i].segs.some((s) => paths[j].segs.some((t) => crosses(s, t)))) errors.push(`arrows: ${paths[i].label} and ${paths[j].label} cross`);
  }
  return errors;
}

export function hitsBox([[x1, y1], [x2, y2]]: [Point, Point], b: Rect, pad = 2): boolean {
  const [l, t, r, btm] = [b.x + pad, b.y + pad, b.x + b.w - pad, b.y + b.h - pad];
  if (x1 === x2) return l < x1 && x1 < r && Math.min(y1, y2) < btm && Math.max(y1, y2) > t;
  return t < y1 && y1 < btm && Math.min(x1, x2) < r && Math.max(x1, x2) > l;
}

/** Straight parts that meet anywhere except at a shared end point, or that run on top of each other. */
export function crosses(s: [Point, Point], t: [Point, Point]): boolean {
  const [[ax1, ay1], [ax2, ay2]] = s, [[bx1, by1], [bx2, by2]] = t;
  const between = (v: number, a: number, b: number) => Math.min(a, b) < v && v < Math.max(a, b);
  const overlap = (a1: number, a2: number, b1: number, b2: number) => Math.min(a1, a2) < Math.max(b1, b2) && Math.min(b1, b2) < Math.max(a1, a2);
  if (ax1 === ax2 && by1 === by2) return between(ax1, bx1, bx2) && between(by1, ay1, ay2);
  if (ay1 === ay2 && bx1 === bx2) return crosses(t, s);
  if (ax1 === ax2 && bx1 === bx2 && ax1 === bx1) return overlap(ay1, ay2, by1, by2);
  if (ay1 === ay2 && by1 === by2 && ay1 === by1) return overlap(ax1, ax2, bx1, bx2);
  return false;
}

export function diagramFiles(dir = "docs"): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".drawio.svg")).map((f) => join(dir, f)).sort();
}

if (import.meta.main) {
  const files = process.argv.length > 2 ? process.argv.slice(2) : diagramFiles();
  let failed = 0;
  for (const f of files) {
    const errors = checkDiagram(readFileSync(f, "utf8"), statSync(f).size);
    if (errors.length) failed++;
    console.log(errors.length ? `FAIL ${f}\n${errors.map((e) => `  - ${e}`).join("\n")}` : `ok   ${f}`);
  }
  console.log(`${files.length} diagrams, ${failed} with broken rules. Rules: docs/superpowers/plans/2026-12-20-documentation-delivery.md#diagram-rules`);
  process.exitCode = failed ? 1 : 0;
}
