/**
 * CODESYS's native XML export (.export files, export_native), as CODESYS V3.5 SP22 writes it:
 *
 *   ExportFile > StructuredView > Single > List2 EntryList > Single (one per object)
 *     IsRoot     True for the objects exported, False for those exported with them
 *     MetaObject Guid, ParentGuid, Name, TypeGuid, Properties (a visualization's SizeX, SizeY)
 *     Object     the object itself
 *
 * A visualization's Object holds VisualElemList > List VisualElementList > one Single per
 * element: VisualElementName (Rectangle), VisualElementTypeName (VisuFbElemSimple),
 * VisualElementIdentifier (the element's name), VisualElementId, VisualElementIdentification
 * (a GUID), Elements (the elements of a group) and VisualElemMemberList: the properties, each an
 * Id and a Value. The Id is the CRC-32 of the property's node id in the property view
 * (m_StaticPosition.iX is Position.X), so the watcher's map of node ids names them.
 */
import { randomUUID } from "node:crypto";
import { parseXml, type El } from "./graphical-read.js";

export const VISU_TYPE = "f18bec89-9fef-401d-9953-2f11739a6808";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (zlib's) of a string's UTF-8 bytes. */
export function crc32(s: string): number {
  let c = 0xffffffff;
  for (const byte of Buffer.from(s, "utf8")) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Property node ids every element has, so positions and texts are named without the watcher's map. */
const KNOWN_NODES: Record<string, string> = {
  "m_StaticPosition.iX": "Position.X",
  "m_StaticPosition.iY": "Position.Y",
  "m_StaticPosition.iWidth": "Position.Width",
  "m_StaticPosition.iHeight": "Position.Height",
  "m_StaticTexts.pstText": "Texts.Text",
  "m_StaticTexts.pstToolTip": "Texts.Tooltip",
  "m_pTextChanges..pVarText": "Text variables.Text variable",
  "m_pTextChanges..pVarTooltip": "Text variables.Tooltip variable",
};

/** Property id -> property path, from node id -> path (the watcher's props) and the known ones. */
export function propertyNames(props: Record<string, string> = {}): Map<number, string> {
  const m = new Map<number, string>();
  for (const [node, path] of Object.entries({ ...KNOWN_NODES, ...props })) m.set(crc32(node), path);
  return m;
}

const lineAt = (xml: string, i: number) => xml.slice(0, i).split("\n").length;
const BAD_AMP = /&(?!(?:lt|gt|amp|quot|apos|#\d+|#x[0-9a-fA-F]+);)/;

/** Why the XML isn't well-formed (with its line), or undefined when it is. */
export function checkWellFormed(xml: string): string | undefined {
  const stack: { name: string; line: number }[] = [];
  let roots = 0;
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)|(<)/g;
  for (const m of xml.matchAll(re)) {
    const line = () => lineAt(xml, m.index);
    if (m[6]) return `line ${line()}: '<' that starts no valid tag (an unclosed tag or a quote missing in an attribute?)`;
    if (m[5] !== undefined) {
      const amp = BAD_AMP.exec(m[5]);
      if (amp) return `line ${lineAt(xml, m.index + amp.index)}: '&' must be written &amp; in text`;
      if (!stack.length && m[5].trim()) return `line ${line()}: text outside the root element`;
      continue;
    }
    if (!m[2]) continue; // comment, declaration, CDATA
    if (BAD_AMP.test(m[3] ?? "")) return `line ${line()}: '&' must be written &amp; in an attribute`;
    if (m[1]) {
      const open = stack.pop();
      if (!open) return `line ${line()}: </${m[2]}> closes nothing`;
      if (open.name !== m[2]) return `line ${line()}: </${m[2]}> closes <${open.name}> opened on line ${open.line}`;
      continue;
    }
    if (!stack.length && ++roots > 1) return `line ${line()}: a second root element <${m[2]}>`;
    if (!m[4]) stack.push({ name: m[2], line: line() });
  }
  if (stack.length) return `<${stack[stack.length - 1]!.name}> opened on line ${stack[stack.length - 1]!.line} is never closed`;
  if (!roots) return "no element at all";
  return undefined;
}

const named = (e: El | undefined, name: string) => e?.children.find((c) => c.attrs.Name === name);
const val = (e: El | undefined, name: string) => named(e, name)?.text.trim();

export interface NativeObject {
  name: string;
  guid?: string;
  parentGuid?: string;
  typeGuid?: string;
  /** Exported itself (true) or with an object above it (false). */
  root: boolean;
  /** The serialized object (its Object element). */
  object?: El;
  meta: El;
}

/** The objects in an .export file, in file order. */
export function nativeObjects(doc: El): NativeObject[] {
  const out: NativeObject[] = [];
  const walk = (e: El) => {
    const meta = named(e, "MetaObject");
    if (meta) {
      out.push({
        name: val(meta, "Name") ?? "",
        guid: val(meta, "Guid"),
        parentGuid: val(meta, "ParentGuid"),
        typeGuid: val(meta, "TypeGuid")?.toLowerCase(),
        root: val(e, "IsRoot") !== "False",
        object: named(e, "Object"),
        meta,
      });
      return;
    }
    e.children.forEach(walk);
  };
  walk(doc);
  return out;
}

export interface Renumbered {
  xml: string;
  /** Elements that got a new id (copies of another element's block). */
  fixed: { object: string; identifier?: string; from: number; to: number }[];
}

/**
 * Give copied element blocks their own VisualElementId and VisualElementIdentification: a block
 * copied with its ids imports, but the build then fails with "non unique ids". The first element
 * with an id keeps it. Done per object of the file, on the text, so nothing else changes.
 */
export function renumberCopies(xml: string): Renumbered {
  const fixed: Renumbered["fixed"] = [];
  const starts = [...xml.matchAll(/<Single Name="MetaObject"/g)].map((m) => m.index);
  if (!starts.length) return { xml, fixed };
  const parts = [xml.slice(0, starts[0])];
  starts.forEach((s, i) => {
    let seg = xml.slice(s, starts[i + 1] ?? xml.length);
    const object = /<Single Name="Name" Type="string">([^<]*)<\/Single>/.exec(seg)?.[1] ?? "?";
    const ids = [...seg.matchAll(/<Single Name="VisualElementId" Type="int">(\d+)<\/Single>/g)].map((m) => Number(m[1]));
    const gen = Number(/<Single Name="UniqueIdGenerator" Type="string">(\d+)<\/Single>/.exec(seg)?.[1] ?? 0);
    let next = Math.max(gen, ...ids.map((n) => n + 1), 0);
    const seenIds = new Set<number>();
    const seenGuids = new Set<string>();
    let renumbered = false;
    // Elements in file order: each block's identifier comes before its id.
    seg = seg.replace(/(<Single Name="VisualElementIdentifier" Type="string">([^<]*)<\/Single>[\s\S]*?)?<Single Name="VisualElementIdentification" Type="System.Guid">([0-9a-fA-F-]+)<\/Single>([\s\S]*?)<Single Name="VisualElementId" Type="int">(\d+)<\/Single>/g, (all, head: string | undefined, ident: string | undefined, guid: string, mid: string, idText: string) => {
      let g = guid.toLowerCase();
      let id = Number(idText);
      if (seenGuids.has(g)) g = randomUUID();
      if (seenIds.has(id)) {
        fixed.push({ object, ...(ident ? { identifier: ident } : {}), from: id, to: next });
        id = next++;
        renumbered = true;
      }
      seenGuids.add(g);
      seenIds.add(id);
      return `${head ?? ""}<Single Name="VisualElementIdentification" Type="System.Guid">${g}</Single>${mid}<Single Name="VisualElementId" Type="int">${id}</Single>`;
    });
    if (renumbered) seg = seg.replace(/(<Single Name="UniqueIdGenerator" Type="string">)\d+(<\/Single>)/, `$1${next}$2`);
    parts.push(seg);
  });
  return { xml: parts.join(""), fixed };
}

const hex = (n: number) => `#${(n >>> 0).toString(16).toUpperCase().padStart(8, "0")}`;

/** A property value as one short line. */
function valueText(v: El | undefined): string {
  if (!v) return "";
  if (v.name === "Null") return "null";
  if (v.name === "Single" && !v.children.length) return v.attrs.Type === "string" ? JSON.stringify(v.text) : v.text.trim();
  const items = v.name === "Single" ? [v] : v.children;
  const one = (e: El): string => {
    const color = val(e, "Color");
    const font = val(e, "FontName");
    const canon = val(e, "CanonicalName");
    if (font) return `font ${font} ${val(e, "FontSize") ?? ""}`.trim();
    if (color !== undefined) return `color ${hex(Number(color))}${canon ? ` (${canon})` : ""}`;
    const simple = e.children.filter((c) => !c.children.length && c.attrs.Name).map((c) => `${c.attrs.Name}=${c.text.trim()}`);
    return simple.length ? `{${simple.slice(0, 4).join(", ")}${simple.length > 4 ? ", ..." : ""}}` : `(${e.attrs.Type ?? e.name})`;
  };
  if (!items.length) return "[]";
  const shown = items.slice(0, 3).map(one).join("; ");
  return items.length > 3 ? `${shown}; ... (${items.length})` : shown;
}

/** Properties the brief outline lists: what an edit usually touches (texts, variables, expressions). */
const BRIEF = /text|variable|tooltip|visuali[sz]ation|expression|frame|reference|invisible|toggle|tap|input|image|bitmap/i;
/** Styling groups the brief outline leaves out (alignment, fonts, colours): the full outline has them. */
const BRIEF_NOT = /^(Text properties|Colors|Farben|Texteigenschaften)\b/;

export interface OutlineOptions {
  /** brief: position, texts and variables; full: every property. */
  detail: "brief" | "full";
  names: Map<number, string>;
}

/** A visualization's elements as text: type, name, position and properties, each property with its id. */
export function visuOutline(o: NativeObject, opts: OutlineOptions): string {
  const sizeX = o.meta ? findNamed(o.meta, "SizeX")?.text.trim() : undefined;
  const sizeY = o.meta ? findNamed(o.meta, "SizeY")?.text.trim() : undefined;
  const list = named(named(o.object, "VisualElemList"), "VisualElementList");
  const lines: string[] = [];
  let count = 0;
  const element = (e: El, depth: number) => {
    count++;
    const pad = "  ".repeat(depth + 1);
    const members = named(named(e, "VisualElemMemberList"), "VisualElemMemberList")?.children ?? [];
    const props = members.map((m) => {
      const id = Number(val(m, "Id"));
      return { id, path: opts.names.get(id), value: named(m, "Value") };
    });
    const pos = ["Position.X", "Position.Y", "Position.Width", "Position.Height"].map((p) => props.find((x) => x.path === p)?.value?.text.trim());
    const at = pos.every((p) => p !== undefined) ? ` at ${pos[0]},${pos[1]} ${pos[2]}x${pos[3]}` : "";
    const ident = val(e, "VisualElementIdentifier");
    const inputs = named(e, "VisualElementInputActions")?.children.length ?? 0;
    lines.push(`${pad}#${val(e, "VisualElementId") ?? "?"} ${val(e, "VisualElementName") ?? "element"}${ident ? ` '${ident}'` : ""} (${val(e, "VisualElementTypeName") ?? "?"})${at}${inputs ? `, ${inputs} input action(s)` : ""}`);
    for (const p of props) {
      if (p.path?.startsWith("Position.")) continue;
      const text = valueText(p.value);
      if (opts.detail === "brief" && (!p.path || !BRIEF.test(p.path) || BRIEF_NOT.test(p.path) || text === '""' || /^"<[^>]*>"$/.test(text) || text === "null")) continue;
      lines.push(`${pad}  ${p.path ?? "?"} [${p.id}] = ${text}`);
    }
    for (const sub of named(e, "Elements")?.children ?? []) element(sub, depth + 1);
  };
  for (const e of list?.children ?? []) element(e, 0);
  const head = `${o.name} (visualization${sizeX && sizeY ? `, ${sizeX} x ${sizeY}` : ""}, ${count} element(s))`;
  return [head, ...lines].join("\n");
}

function findNamed(e: El, name: string): El | undefined {
  if (e.attrs.Name === name) return e;
  for (const c of e.children) {
    const f = findNamed(c, name);
    if (f) return f;
  }
  return undefined;
}

/** Parse an .export file's text (a byte order mark is dropped). */
export function parseNative(xml: string): { doc: El; objects: NativeObject[] } {
  const doc = parseXml(xml.replace(/^﻿/, ""));
  return { doc, objects: nativeObjects(doc) };
}
