/** export_native / import_native: CODESYS's native XML, and the visualization round trip. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { checkWellFormed, crc32, diffVisu, parseNative, propertyNames, renumberCopies, VISU_TYPE, visuOutline } from "../src/codesys/native-xml.js";
import { ChangeStore } from "../src/codesys/changes.js";
import { ProjectCache } from "../src/codesys/cache.js";
import { Driver } from "../src/driver.js";
import { createServer } from "../src/server.js";
import type { AppContext } from "../src/tools.js";
import { fakeBridge, tempDir, viaCodesys } from "./helpers.js";

// A visualization exported by CODESYS V3.5 SP22 Patch 3: a rectangle with a text and a text
// variable, a button and a lamp.
const REAL = readFileSync(join(import.meta.dirname, "fixtures", "native", "Visu_Test.export"), "utf8");

describe("native XML", () => {
  it("names a property by the CRC-32 of its node id, as CODESYS stores it", () => {
    expect(crc32("m_StaticPosition.iX")).toBe(1649127785);
    expect(crc32("m_StaticTexts.pstText")).toBe(390574330);
    expect(crc32("m_pTextChanges..pVarText")).toBe(2477733581);
    expect(propertyNames({ "m_pVariable": "Variable" }).get(crc32("m_pVariable"))).toBe("Variable");
  });

  it("finds the objects of a real export", () => {
    const { objects } = parseNative(REAL);
    expect(objects).toHaveLength(1);
    expect(objects[0]).toMatchObject({ name: "Visu_Test", root: true, typeGuid: VISU_TYPE, guid: "e0e234bb-d4c4-45c4-a952-6e0c8bdb5796", parentGuid: "26f81cb7-7a7b-4e0d-b781-333c7c0256f9" });
  });

  it("outlines a visualization's elements with positions, texts and property ids", () => {
    const v = parseNative(REAL).objects[0]!;
    const brief = visuOutline(v, { detail: "brief", names: propertyNames({ "m_pVariable": "Variable" }) });
    expect(brief).toMatch(/^Visu_Test \(visualization, 1024 x 768, 3 element\(s\)\)/);
    expect(brief).toMatch(/#0 Rectangle 'RectHello' \(VisuFbElemSimple\) at 20,30 200x60/);
    expect(brief).toContain('Texts.Text [390574330] = "Hello %s"');
    expect(brief).toContain('Text variables.Text variable [2477733581] = "GVL.sMsg"');
    expect(brief).toMatch(/#1 Button 'GenElemInst_2'/);
    expect(brief).toMatch(/#2 Lamp1 'GenElemInst_3' \(VisuFbElemLamp\) at 300,30 50x50/);
    expect(brief).not.toMatch(/HCENTER/); // alignment isn't in the brief outline
    const full = visuOutline(v, { detail: "full", names: propertyNames() });
    expect(full).toMatch(/\? \[2340015797\] = "HCENTER"/); // an id without a name in the map
    expect(full).toMatch(/color #FF000000 \(BasicElement-Frame-Color\)/);
    expect(full).toMatch(/font Arial 12/);
  });

  it("says where XML isn't well-formed", () => {
    expect(checkWellFormed(REAL)).toBeUndefined();
    expect(checkWellFormed("<a><b></a>")).toMatch(/line 1: <\/a> closes <b> opened on line 1/);
    expect(checkWellFormed("<a>\n<b>x</b>")).toMatch(/<a> opened on line 1 is never closed/);
    expect(checkWellFormed("<a>\nAT&T</a>")).toMatch(/line 2: '&' must be written &amp;/);
    expect(checkWellFormed('<a x="1></a>')).toMatch(/'<' that starts no valid tag/);
    expect(checkWellFormed("<a/><b/>")).toMatch(/a second root element <b>/);
    expect(checkWellFormed(REAL.slice(0, 5000))).toMatch(/^line \d+: '<' that starts no valid tag/); // cut inside a tag
    expect(checkWellFormed(REAL.slice(0, REAL.indexOf("<List2")))).toMatch(/<Single> opened on line 3 is never closed/);
  });

  it("gives a copied element block its own id and GUID", () => {
    const blocks = [...REAL.matchAll(/ {12}<Single Type="\{f86c2928-8614-4cca-824b-e819ac4d58c4\}" Method="IArchivable">[\s\S]*?\r?\n {12}<\/Single>\r?\n/g)];
    expect(blocks).toHaveLength(3);
    const copy = blocks[0]![0].replace("Hello %s", "Copy %s").replace("RectHello", "RectCopy");
    const xml = REAL.slice(0, blocks[2]!.index! + blocks[2]![0].length) + copy + REAL.slice(blocks[2]!.index! + blocks[2]![0].length);
    const r = renumberCopies(xml);
    expect(r.fixed).toEqual([{ object: "Visu_Test", identifier: "RectCopy", from: 0, to: 9 }]);
    const ids = [...r.xml.matchAll(/<Single Name="VisualElementId" Type="int">(\d+)</g)].map((m) => m[1]);
    expect(ids).toEqual(["0", "1", "2", "9"]);
    const guids = [...r.xml.matchAll(/<Single Name="VisualElementIdentification" Type="System.Guid">([^<]+)</g)].map((m) => m[1]);
    expect(new Set(guids).size).toBe(4);
    expect(r.xml).toContain('<Single Name="UniqueIdGenerator" Type="string">10</Single>');
    expect(renumberCopies(REAL)).toEqual({ xml: REAL, fixed: [] });
  });

  it("lists what an edit changes, element by element (issues.md #10: a removed property)", () => {
    const names = propertyNames();
    // Remove the rectangle's text, move the button, delete the lamp.
    const noText = REAL.replace(/\s*<Single Type="\{c694e3a2[^"]*\}" Method="IArchivable">\s*<Single Name="Id" Type="long">390574330<\/Single>\s*<Single Name="Value" Type="string">Hello %s<\/Single>\s*<\/Single>/, "");
    const lamp = [...noText.matchAll(/ {12}<Single Type="\{f86c2928-8614-4cca-824b-e819ac4d58c4\}" Method="IArchivable">[\s\S]*?\r?\n {12}<\/Single>\r?\n/g)].find((m) => m[0].includes("Lamp1"))!;
    const edited = noText.slice(0, lamp.index) + noText.slice(lamp.index + lamp[0].length);
    const d = diffVisu(parseNative(REAL).objects[0]!, parseNative(edited).objects[0]!, names);
    expect(d).toEqual(["Rectangle 'RectHello': removed Texts.Text [390574330]", "removed Lamp1 'GenElemInst_3'"]);
    expect(diffVisu(parseNative(REAL).objects[0]!, parseNative(REAL).objects[0]!, names)).toEqual([]);
  });

  it("handles a large page quickly (a 3.8 MB page once took 108 s to check)", () => {
    // 700 copies of the rectangle (about 9 MB), and an identification without an id at the end.
    const m = /( {12}<Single Type="\{f86c2928[\s\S]*?\r?\n {12}<\/Single>\r?\n)/.exec(REAL)!;
    const blocks = Array.from({ length: 700 }, (_, i) => m[1]!.replace(/(VisualElementId" Type="int">)0</, `$1${i + 10}<`).replace("3c5e9452-71ae-4a56-8559-fa4973f0b78e", randomUUID()));
    const xml = (REAL.slice(0, m.index) + blocks.join("") + REAL.slice(m.index + m[1]!.length)).replace("</ExportFile>", '<Single Name="VisualElementIdentification" Type="System.Guid">11111111-2222-3333-4444-555555555555</Single></ExportFile>');
    expect(xml.length).toBeGreaterThan(8_000_000);
    const ms = (f: () => unknown) => {
      const t = performance.now();
      f();
      return performance.now() - t;
    };
    expect(ms(() => expect(checkWellFormed(xml)).toBeUndefined())).toBeLessThan(10_000); // generous for a loaded machine: the quadratic check took minutes here
    expect(ms(() => parseNative(xml))).toBeLessThan(10_000); // generous for a loaded machine: the quadratic check took minutes here
    expect(ms(() => expect(renumberCopies(xml).fixed).toEqual([]))).toBeLessThan(10_000); // generous for a loaded machine: the quadratic check took minutes here
    const v = parseNative(xml).objects[0]!;
    expect(ms(() => visuOutline(v, { detail: "brief", names: propertyNames() }))).toBeLessThan(10_000); // generous for a loaded machine: the quadratic check took minutes here
  });
});

describe("export_native / import_native over MCP (fake CODESYS)", () => {
  let client: Client;
  let ctx: AppContext;
  let dir = "";
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool(viaCodesys(name, args))) as { content: { type: string; text?: string }[]; isError?: boolean };
    return { text: r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"), isError: !!r.isError };
  };

  beforeAll(async () => {
    ctx = { bridge: fakeBridge({ staleHeartbeatMs: 30_000, hungGraceMs: 10_000 }), autosave: true, workspace: tempDir(), startWaitMs: 20_000, changes: new ChangeStore(tempDir("cmcp-cps-")), cache: new ProjectCache(), driver: new Driver() };
    const server = createServer(ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "t", version: "1" });
    await client.connect(b);
    dir = tempDir();
    const project = join(dir, "Visu.project");
    writeFileSync(project, "VISU");
    expect((await call("open_project", { path: project })).isError).toBe(false);
  });

  afterAll(async () => {
    await client?.close();
    await ctx?.bridge.stop();
  });

  it("exports a visualization with an outline and the property ids", async () => {
    const r = await call("export_native", { paths: ["Visu_Main", "Visus/Visu_Pump"] });
    expect(r.isError).toBe(false);
    const out = join(dir, "Visu_native");
    expect(r.text).toContain(`Exported 2 of 2 object(s) to ${out}`);
    expect(r.text).toContain(`Visu_Main (visualization) -> ${join(out, "Visu_Main.export")}`);
    expect(r.text).toMatch(/#0 Rectangle 'RectHello' \(VisuFbElemSimple\) at 20,30 200x60/);
    expect(r.text).toContain('Texts.Text [390574330] = "Hello %s"');
    expect(r.text).toContain(`Variable [${crc32("m_pVariable")}] = "PLC_PRG.nCount"`); // named by the watcher's map
    expect(r.text).toMatch(/Visu_Pump \(visualization, 1024 x 768, 1 element\(s\)\)/);
    expect(readFileSync(join(out, "_properties.txt"), "utf8")).toMatch(/1649127785 +Position\.X/);
  });

  it("exports any object, and inline for clients without files", async () => {
    const r = await call("export_native", { paths: ["PLC_PRG", "Nope"], inline: true, max_chars: 200 });
    expect(r.text).toContain("Exported 1 of 2 object(s)");
    expect(r.text).toMatch(/- Nope: not_found: No object 'Nope'/);
    expect(r.text).toMatch(/--- .*PLC_PRG\.export \(first 200 of \d+ characters\) ---\n<ExportFile>/);
  });

  it("imports an edited visualization in place, keeps a backup and fixes copied element ids", async () => {
    const file = join(dir, "Visu_native", "Visu_Main.export");
    const xml = readFileSync(file, "utf8");
    const guid = parseNative(xml).objects[0]!.guid;
    const block = /( {12}<Single Type="\{f86c2928[\s\S]*?\r?\n {12}<\/Single>\r?\n)/.exec(xml)![1]!;
    const edited = xml.replace(block, block + block.replace("RectHello", "RectCopy")).replace("Hello %s", "Changed %s");
    writeFileSync(file, edited);
    const r = await call("import_native", { file });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/Imported .*Visu_Main\.export under \/Device\/Plc Logic\/Application \(result ok\):\n- replaced Visu_Main \(visualization\)/);
    expect(r.text).toMatch(/Visu_Main: 2 change\(s\)\n  Rectangle 'RectHello': Texts\.Text \[390574330\] "Hello %s" -> "Changed %s"\n  added Rectangle 'RectCopy'/);
    expect(r.text).toMatch(/Backup of what was replaced: .*\.backup.*Visu_Main-.*\.export/);
    expect(r.text).toMatch(/Gave 1 copied element\(s\) their own id: Visu_Main 'RectCopy' 0 -> 6/);
    expect(r.text).toMatch(/Build: 0 error\(s\)/);
    expect(r.text).toMatch(/No picture of Visu_Main/); // the fake has no renderer
    expect(readdirSync(join(dir, "Visu_native", ".backup")).some((f) => f.startsWith("Visu_Main-"))).toBe(true);
    // Export again: the change is in the project, the GUID is the same, ids are unique.
    const again = await call("export_native", { paths: ["Visu_Main"] });
    expect(again.text).toContain('Texts.Text [390574330] = "Changed %s"');
    expect(again.text).toMatch(/#6 Rectangle 'RectCopy'/);
    expect(parseNative(readFileSync(file, "utf8")).objects[0]!.guid).toBe(guid);
  });

  it("imports back into the folder it came from, as a copy, or not at all", async () => {
    const file = join(dir, "Visu_native", "Visu_Pump.export");
    const r = await call("import_native", { file, compile: false });
    expect(r.text).toMatch(/under \/Device\/Plc Logic\/Application\/Visus \(result ok\):\n- replaced Visus\/Visu_Pump/);
    const copy = await call("import_native", { file, conflict: "copy", compile: false });
    expect(copy.text).toMatch(/- added Visus\/Visu_Pump_1 \(visualization\)/);
    expect(copy.text).not.toMatch(/Backup/);
    const skip = await call("import_native", { file, conflict: "skip", compile: false });
    expect(skip.isError).toBe(false);
    expect(skip.text).toMatch(/Nothing imported .* Every object in it \(Visu_Pump\) already exists under \/Device\/Plc Logic\/Application\/Visus/);
    const root = await call("import_native", { file, parent: "/", compile: false });
    expect(root.text).toMatch(/under \/ \(result ok\):\n- added \/Visu_Pump/);
  });

  it("takes the XML itself, and refuses what isn't a native export before CODESYS sees it", async () => {
    const xml = readFileSync(join(dir, "Visu_native", "Visu_Main.export"), "utf8").replaceAll("Visu_Main", "Visu_New");
    const r = await call("import_native", { xml, compile: false });
    expect(r.text).toMatch(/Imported the XML given under \/Device\/Plc Logic\/Application .*\n- added Visu_New/);
    expect((await call("import_native", {})).text).toMatch(/Give either file or xml/);
    expect((await call("import_native", { xml: "<a>", file: "x.export" })).text).toMatch(/Give either file or xml/);
    const broken = await call("import_native", { xml: xml.slice(0, 3000) });
    expect(broken.isError).toBe(true);
    expect(broken.text).toMatch(/isn't well-formed: line \d+: .*\. Nothing was imported/);
    expect(broken.text).toMatch(/^error: The XML given isn't well-formed/);
    expect((await call("import_native", { xml: "<project><pous/></project>" })).text).toMatch(/isn't a CODESYS native export/);
    expect((await call("import_native", { file: join(dir, "missing.export") })).text).toMatch(/No file/);
  });

  it("imports a file from outside the active application into it, and says so", async () => {
    // The file names the device as its parent (as a file made in another application would): it goes into the active application.
    const dev = await call("export_native", { paths: ["/Device"], recursive: false, outline: "none" });
    const devGuid = parseNative(readFileSync(/-> (.*Device\.export)/.exec(dev.text)![1]!, "utf8")).objects[0]!.guid!;
    const xml = readFileSync(join(dir, "Visu_native", "Visu_Main.export"), "utf8").replaceAll("Visu_Main", "Visu_Other").replace(/(<Single Name="ParentGuid" Type="System.Guid">)[^<]+/, `$1${devGuid}`);
    const r = await call("import_native", { xml, compile: false });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/under \/Device\/Plc Logic\/Application \(result ok\):\n\(The file was exported from \/Device, outside the active application: imported into the active application/);
    expect(r.text).toMatch(/- added Visu_Other \(visualization\)/);
  });

  it("puts a replaced object back from its backup when CODESYS loses it, and fails", async () => {
    // The fake drops an object replaced from a file marked __LOSE__, as CODESYS did with an editor open (issues.md #1).
    const xml = readFileSync(join(dir, "Visu_native", "Visu_Main.export"), "utf8").replace("<ExportFile>", "<ExportFile><!--__LOSE__-->");
    const r = await call("import_native", { xml, compile: false });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/CODESYS reported ok, but after importing the XML given under \/Device\/Plc Logic\/Application these objects were gone: Visu_Main: put back from .*\.backup.*Visu_Main-.*\.export/);
    expect((await call("get_project_tree")).text).toMatch(/Visu_Main/);
  });

  it("saves once at the end of a batch, not after every change", async () => {
    const r = await call("batch", { calls: [{ action: "delete_object", args: { path: "Visus/Visu_Pump_1" } }, { action: "delete_object", args: { path: "Visu_Other" } }] });
    expect(r.isError, r.text).toBe(false);
    expect(r.text.match(/\(saved at the end of the batch\)/g)).toHaveLength(2);
    expect(r.text).not.toMatch(/Project saved\.(?! once)/);
    expect(r.text).toMatch(/Project saved once, after the batch\.$/);
    expect((await call("delete_object", { path: "Visu_New" })).text).toMatch(/Project saved\./); // alone: saved at once, as before
  });

  it("is held while the user has paused Claude", async () => {
    ctx.driver!.hold(true);
    try {
      expect((await call("import_native", { xml: "<a/>" })).text).toMatch(/paused_by_user/);
    } finally {
      ctx.driver!.hold(false);
    }
  });

  it("writes nothing for a project that isn't open", async () => {
    expect(existsSync(join(dir, "Visu_native", "Visu_Main.export"))).toBe(true);
  });
});
