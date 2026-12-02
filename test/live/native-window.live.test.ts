/**
 * import_native with CODESYS's window (--show-window): replacing a visualization whose editor is
 * open (issues.md #1), and a file whose parent lies outside the active application (#2).
 * Run with:
 *   CODESYS_LIVE=1 npx vitest run test/live/native-window.live.test.ts
 * Optional: CODESYS_PATH, CODESYS_PROFILE. Opens a CODESYS window for a few minutes, and closes it.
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
const dir = tempDir("cmcp-native-window-live-");
const log: string[] = [];
let client: Client;
let ctx: AppContext;
let pid: number | undefined;
const FIXTURE = join(import.meta.dirname, "..", "fixtures", "native", "Visu_Test.export");

async function call(name: string, args: Record<string, unknown> = {}) {
  type Reply = { content: { type: string; text?: string; data?: string }[]; isError?: boolean };
  let r = (await client.callTool(viaCodesys(name, args), undefined, { timeout: LONG })) as Reply;
  for (let i = 0; i < 30 && /is still running in CODESYS/.test(r.content.map((c) => c.text ?? "").join("")); i++) r = (await client.callTool(viaCodesys("result"), undefined, { timeout: LONG })) as Reply;
  const text = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  log.push(`> ${name} ${JSON.stringify(args).slice(0, 300)}\n${text.slice(0, 3000)}`);
  return { text, isError: !!r.isError };
}
async function ok(name: string, args: Record<string, unknown> = {}) {
  const r = await call(name, args);
  expect(r.isError, `${name}: ${r.text}`).toBe(false);
  return r;
}

describe("live CODESYS with its window: import_native over an open editor, and from another application", () => {
  beforeAll(async () => {
    const cs = resolveCodesys(process.env.CODESYS_PATH, process.env.CODESYS_PROFILE);
    const bridge = new CodesysBridge({ command: cs.exe, profile: cs.profile, additionalFolder: cs.install.additionalFolder, watcherSource: WATCHER, sessionRoot: join(dir, "sessions"), noUI: false, log: (m) => log.push(m) });
    ctx = { bridge, autosave: true, workspace: dir, templatesDir: cs.install.templatesDir, codesys: { exe: cs.exe, profile: cs.profile, label: cs.install.label }, startWaitMs: LONG };
    const server = createServer(ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "native-window-live", version: "1" });
    await client.connect(b);
    await bridge.start();
    pid = bridge.health().pid;
    await ok("create_project", { path: "Window.project" });
    await ok("create_object", { kind: "gvl", name: "GVL", declaration: "VAR_GLOBAL\n    xLamp : BOOL;\n    sMsg : STRING := 'hello';\nEND_VAR" });
    await ok("import_native", { file: FIXTURE, compile: false, picture: false });
  }, LONG);

  afterAll(async () => {
    await call("close_project", { discardChanges: true }).catch(() => undefined);
    await client?.close();
    await ctx?.bridge.stop();
    if (pid) {
      try {
        process.kill(pid); // the window outlives the bridge: close it
      } catch {
        /* already gone */
      }
    }
    process.stderr.write(`\n---- native window live log (${dir}) ----\n${log.join("\n")}\n`);
  }, 120_000);

  it("closes the visualization's open editor, replaces it and keeps it (issues.md #1)", async () => {
    await ok("show_in_codesys", { path: "Visu_Test" });
    await ok("export_native", { paths: ["Visu_Test"], outline: "none" });
    const file = join(dir, "Window_native", "Visu_Test.export");
    writeFileSync(file, readFileSync(file, "utf8").replace("Hello %s", "From the window %s"));
    for (let round = 1; round <= 2; round++) {
      // Twice, with the editor opened again: the loss alternated with every import.
      if (round === 2) await ok("show_in_codesys", { path: "Visu_Test" });
      const r = await ok("import_native", { file });
      expect(r.text).toMatch(/under \/[^\n]+\/Application \(result ok\):\n- replaced Visu_Test \(visualization\)/);
      expect(r.text).toMatch(/Closed 1 editor\(s\) of the replaced object\(s\) in the CODESYS window first/);
      expect(r.text).toMatch(/Build: 0 error\(s\)/);
      expect((await ok("get_project_tree")).text).toMatch(/Visu_Test/);
    }
  }, LONG);

  it("closes the editors it opened, and only those (issues.md #3, #16)", async () => {
    await ok("show_in_codesys", { path: "Visu_Test" });
    await ok("show_in_codesys", { path: "GVL" });
    expect((await ok("close_editors")).text).toBe("Closed 2 editor(s) the toolkit had opened.");
    expect((await ok("close_editors")).text).toBe("No editor the toolkit opened was open.");
  }, LONG);

  it("imports a file whose parent lies outside the active application into it, and says where it came from (issues.md #2)", async () => {
    const dev = await ok("export_native", { paths: ["/" + (await ok("set_active_application")).text.split("\n")[1]!.replace(/^\* \//, "").split("/")[0]], recursive: false, outline: "none" });
    const devGuid = parseNative(readFileSync(/-> (.*\.export)/.exec(dev.text)![1]!, "utf8")).objects[0]!.guid!;
    const xml = readFileSync(FIXTURE, "utf8").replaceAll("Visu_Test", "Visu_Other").replace(/(<Single Name="ParentGuid" Type="System.Guid">)[^<]+/, `$1${devGuid}`).replace(/(<Single Name="Guid" Type="System.Guid">)[^<]+/, "$1aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    const r = await ok("import_native", { xml, compile: false, picture: false });
    expect(r.text).toMatch(/\(The file was exported from \/[^,]+, outside the active application: imported into the active application/);
    expect(r.text).toMatch(/- added Visu_Other \(visualization\)/);
  }, LONG);
});
