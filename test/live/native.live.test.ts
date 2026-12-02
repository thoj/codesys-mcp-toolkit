/**
 * export_native / import_native on a real CODESYS: a visualization from another project is
 * imported, exported, edited as XML (a text, a position, a copied element), imported back in place.
 * Run with:
 *   CODESYS_LIVE=1 npx vitest run test/live/native.live.test.ts
 * Optional: CODESYS_PATH, CODESYS_PROFILE. Works on a fresh project in a temp folder, headless.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { CodesysBridge } from "../../src/bridge/bridge.js";
import { resolveCodesys } from "../../src/codesys/install.js";
import { parseNative } from "../../src/codesys/native-xml.js";
import { createServer } from "../../src/server.js";
import type { AppContext } from "../../src/tools.js";
import { tempDir, viaCodesys, WATCHER } from "../helpers.js";

const LONG = 900_000;
const dir = tempDir("cmcp-native-live-");
const log: string[] = [];
let client: Client;
let ctx: AppContext;
// A visualization CODESYS V3.5 SP22 exported from another project: a rectangle showing GVL.sMsg, a button, a lamp on GVL.xLamp.
const FIXTURE = join(import.meta.dirname, "..", "fixtures", "native", "Visu_Test.export");

async function call(name: string, args: Record<string, unknown> = {}) {
  type Reply = { content: { type: string; text?: string; data?: string }[]; isError?: boolean };
  let r = (await client.callTool(viaCodesys(name, args), undefined, { timeout: LONG })) as Reply;
  // A call that runs past 50 s replies "still running" (the client gives up at 60 s): wait for its result.
  for (let i = 0; i < 30 && /is still running in CODESYS/.test(r.content.map((c) => c.text ?? "").join("")); i++) r = (await client.callTool(viaCodesys("result"), undefined, { timeout: LONG })) as Reply;
  const text = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  const img = r.content.find((c) => c.type === "image")?.data;
  log.push(`> ${name} ${JSON.stringify(args).slice(0, 300)}\n${text.slice(0, 3000)}`);
  return { text, img, isError: !!r.isError };
}
async function ok(name: string, args: Record<string, unknown> = {}) {
  const r = await call(name, args);
  expect(r.isError, `${name}: ${r.text}`).toBe(false);
  return r;
}

describe("live CODESYS: a visualization as native XML, edited and imported back", () => {
  beforeAll(async () => {
    const cs = resolveCodesys(process.env.CODESYS_PATH, process.env.CODESYS_PROFILE);
    const bridge = new CodesysBridge({ command: cs.exe, profile: cs.profile, additionalFolder: cs.install.additionalFolder, watcherSource: WATCHER, sessionRoot: join(dir, "sessions"), log: (m) => log.push(m) });
    ctx = { bridge, autosave: true, workspace: dir, templatesDir: cs.install.templatesDir, codesys: { exe: cs.exe, profile: cs.profile, label: cs.install.label }, startWaitMs: LONG };
    const server = createServer(ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "native-live", version: "1" });
    await client.connect(b);
    await bridge.start();
    await ok("create_project", { path: "Native.project" });
    await ok("create_object", { kind: "gvl", name: "GVL", declaration: "VAR_GLOBAL\n    xLamp : BOOL;\n    sMsg : STRING := 'hello';\nEND_VAR" });
  }, LONG);

  afterAll(async () => {
    await client?.close();
    await ctx?.bridge.stop();
    process.stderr.write(`\n---- native live log (${dir}) ----\n${log.join("\n")}\n`);
  }, 120_000);

  it("imports a visualization exported from another project, compiles it and shows it", async () => {
    const r = await ok("import_native", { file: FIXTURE });
    // The fixture comes from another project: its parent isn't here, so it goes into the active application, named by its full path.
    expect(r.text).toMatch(/under \/[^\n]+\/Application \(result ok\):\n- added Visu_Test \(visualization\)/);
    expect(r.text).toMatch(/- added Visualization Manager \(visualization manager\)/); // CODESYS adds it with the first visualization
    expect(r.text).toMatch(/Build: 0 error\(s\)/);
    expect(r.img, r.text).toBeTruthy();
    writeFileSync(join(dir, "imported.png"), Buffer.from(r.img!, "base64"));
  }, LONG);

  it("exports it with an outline naming the properties from CODESYS's property view", async () => {
    const r = await ok("export_native", { paths: ["Visu_Test"] });
    expect(r.text).toMatch(/#0 Rectangle 'RectHello' \(VisuFbElemSimple\) at 20,30 200x60/);
    expect(r.text).toContain('Texts.Text [390574330] = "Hello %s"');
    expect(r.text).toMatch(/#2 Lamp1 'GenElemInst_3' \(VisuFbElemLamp\) at 300,30 50x50/);
    expect(r.text).toMatch(/\n {4}Variable \[\d+\] = "GVL\.xLamp"/); // the lamp's variable, named by the map
    expect(r.text).not.toMatch(/HCENTER|Frame color/); // styling only in the full outline
    expect(r.text).not.toMatch(/\? \[\d+\] = "GVL\.xLamp"/);
    expect(readFileSync(join(dir, "Native_native", "_properties.txt"), "utf8")).toMatch(/1649127785 +Position\.X/);
  }, LONG);

  it("imports an edited copy in place: new text and position, a copied element with its own id, same GUID, 0 errors", async () => {
    const file = join(dir, "Native_native", "Visu_Test.export");
    const xml = readFileSync(file, "utf8");
    const guid = parseNative(xml).objects[0]!.guid;
    const block = /( {12}<Single Type="\{f86c2928[\s\S]*?\r?\n {12}<\/Single>\r?\n)/.exec(xml)![1]!;
    const copy = block
      .replace("RectHello", "RectCopy")
      .replace(/(<Single Name="Id" Type="long">357335551<\/Single>\s*<Single Name="Value" Type="int">)30</, "$1200<"); // Position.Y
    const edited = xml
      .replace(block, block + copy)
      .replace("Hello %s", "Changed %s")
      .replace(/(<Single Name="Id" Type="long">1649127785<\/Single>\s*<Single Name="Value" Type="int">)20</, "$177<"); // Position.X of the first
    writeFileSync(file, edited);
    const r = await ok("import_native", { file });
    expect(r.text).toMatch(/- replaced Visu_Test \(visualization\)/);
    expect(r.text).toMatch(/Gave 1 copied element\(s\) their own id: Visu_Test 'RectCopy' 0 -> \d+/);
    expect(r.text).toMatch(/Visu_Test: 2 change\(s\)\n {2}Rectangle 'RectHello': Position\.X \[1649127785\] 20 -> 77; Texts\.Text \[390574330\] "Hello %s" -> "Changed %s"\n {2}added Rectangle 'RectCopy'/);
    expect(r.text).toMatch(/Backup of what was replaced: .*Visu_Test-/);
    expect(r.text).toMatch(/Build: 0 error\(s\)/);
    expect(r.img).toBeTruthy();
    writeFileSync(join(dir, "edited.png"), Buffer.from(r.img!, "base64"));
    const again = await ok("export_native", { paths: ["Visu_Test"] });
    expect(again.text).toMatch(/#0 Rectangle 'RectHello' \(VisuFbElemSimple\) at 77,30 200x60/);
    expect(again.text).toContain('Texts.Text [390574330] = "Changed %s"');
    expect(again.text).toMatch(/#\d+ Rectangle 'RectCopy' \(VisuFbElemSimple\) at 20,200 200x60/);
    expect(parseNative(readFileSync(file, "utf8")).objects[0]!.guid).toBe(guid);
  }, LONG);

  it("skips or copies an object that exists, and refuses broken XML before CODESYS sees it", async () => {
    const file = join(dir, "Native_native", "Visu_Test.export");
    expect((await ok("import_native", { file, conflict: "skip", compile: false })).text).toMatch(/Nothing imported/);
    expect((await ok("import_native", { file, conflict: "copy", compile: false, picture: false })).text).toMatch(/- added Visu_Test_1 \(visualization\)/);
    const broken = await call("import_native", { xml: readFileSync(file, "utf8").replace("</ExportFile>", "") });
    expect(broken.isError).toBe(true);
    expect(broken.text).toMatch(/The XML given isn't well-formed: <ExportFile> opened on line 1 is never closed/);
  }, LONG);
});
