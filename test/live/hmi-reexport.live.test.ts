/**
 * hmi_export_codesys exported again on a real CODESYS (issues.md #19): a start page chosen among the
 * HMI's pages stays the start page, and a page made a dialog stays a dialog.
 * Run with:
 *   CODESYS_LIVE=1 npx vitest run test/live/hmi-reexport.live.test.ts
 * Optional: CODESYS_PATH, CODESYS_PROFILE. Works on a fresh project in a temp folder, headless.
 */
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { CodesysBridge } from "../../src/bridge/bridge.js";
import { resolveCodesys } from "../../src/codesys/install.js";
import { createServer } from "../../src/server.js";
import type { AppContext } from "../../src/tools.js";
import { tempDir, viaCodesys, WATCHER } from "../helpers.js";

const LONG = 1_800_000;
const dir = tempDir("cmcp-hmi-reexport-live-");
const log: string[] = [];
let client: Client;
let ctx: AppContext;

async function call(name: string, args: Record<string, unknown> = {}) {
  type Reply = { content: { type: string; text?: string }[]; isError?: boolean };
  let r = (await client.callTool(viaCodesys(name, args), undefined, { timeout: LONG })) as Reply;
  for (let i = 0; i < 60 && /is still running in CODESYS/.test(r.content.map((c) => c.text ?? "").join("")); i++) r = (await client.callTool(viaCodesys("result"), undefined, { timeout: LONG })) as Reply;
  const text = r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
  log.push(`> ${name} ${JSON.stringify(args).slice(0, 300)}\n${text.slice(0, 3000)}`);
  return { text, isError: !!r.isError };
}
async function ok(name: string, args: Record<string, unknown> = {}) {
  const r = await call(name, args);
  expect(r.isError, `${name}: ${r.text}`).toBe(false);
  return r;
}

const page = (name: string, title: string) => ({ name, title, login: false, widgets: [{ type: "value", title: "Level", at: [1, 1, 4, 3], value: "PLC_PRG.rLevel", unit: "%" }] });

describe("live CODESYS: exporting the HMI again keeps the start page and dialogs chosen in CODESYS", () => {
  beforeAll(async () => {
    const cs = resolveCodesys(process.env.CODESYS_PATH, process.env.CODESYS_PROFILE);
    const bridge = new CodesysBridge({ command: cs.exe, profile: cs.profile, additionalFolder: cs.install.additionalFolder, watcherSource: WATCHER, sessionRoot: join(dir, "sessions"), log: (m) => log.push(m) });
    ctx = { bridge, autosave: true, workspace: dir, templatesDir: cs.install.templatesDir, codesys: { exe: cs.exe, profile: cs.profile, label: cs.install.label }, startWaitMs: LONG };
    const server = createServer(ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "hmi-reexport-live", version: "1" });
    await client.connect(b);
    await bridge.start();
    await ok("create_project", { path: "Reexport.project" });
    await ok("write_object", { path: "PLC_PRG", declaration: "PROGRAM PLC_PRG\nVAR\n    rLevel : REAL := 40;\nEND_VAR", implementation: "rLevel := rLevel;" });
    await ok("hmi_save_screen", { screen: page("Overview", "Overview") });
    await ok("hmi_save_screen", { screen: page("Detail", "Detail") });
  }, LONG);

  afterAll(async () => {
    await client?.close();
    await ctx?.bridge.stop();
    process.stderr.write(`\n---- hmi re-export live log (${dir}) ----\n${log.join("\n")}\n`);
  }, 120_000);

  it("first export: the first page is the start page", async () => {
    const r = await ok("hmi_export_codesys");
    expect(r.text).toMatch(/Start page Visu_Overview at /);
  }, LONG);

  it("exported again: Visu_Detail, made start page and dialog in CODESYS, stays both", async () => {
    // What the user did by hand in CODESYS: Visu_Detail as start page, and as a dialog.
    await ctx.bridge.call("visu.manager", { start: "Visu_Detail", save: true }, { timeoutMs: 120_000 });
    await ctx.bridge.call("visu.build", { name: "Visu_Detail", replace: true, elements: [], dialog: true, save: true }, { timeoutMs: 300_000 });
    const r = await ok("hmi_export_codesys");
    expect(r.text).toMatch(/Start page Visu_Detail kept \(chosen in CODESYS\)/);
    expect(r.text).toMatch(/Visu_Detail stays a dialog, as it was made in CODESYS/);
    expect(r.text).not.toMatch(/Visu_Overview stays a dialog/);
  }, LONG);
});
