/** A project with two applications: the active application, imports into it, closing, write_object from files, not-found hints. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { ProjectCache } from "../src/codesys/cache.js";
import { Driver } from "../src/driver.js";
import { createServer } from "../src/server.js";
import type { AppContext } from "../src/tools.js";
import { fakeBridge, tempDir, viaCodesys } from "./helpers.js";

describe("two applications, closing, files (fake CODESYS)", () => {
  let client: Client;
  let ctx: AppContext;
  let dir = "";
  let project = "";
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool(viaCodesys(name, args))) as { content: { type: string; text?: string }[]; isError?: boolean };
    return { text: r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"), isError: !!r.isError };
  };

  beforeAll(async () => {
    ctx = { bridge: fakeBridge({ staleHeartbeatMs: 30_000, hungGraceMs: 10_000 }), autosave: true, workspace: tempDir(), startWaitMs: 20_000, cache: new ProjectCache(), driver: new Driver() };
    const server = createServer(ctx);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: "t", version: "1" });
    await client.connect(b);
    dir = tempDir();
    project = join(dir, "Two.project");
    writeFileSync(project, "TWOAPPS");
    expect((await call("open_project", { path: project })).isError).toBe(false);
  });

  afterAll(async () => {
    await client?.close();
    await ctx?.bridge.stop();
  });

  it("lists the applications by full path and switches the active one", async () => {
    expect((await call("set_active_application")).text).toBe("Applications (* active):\n* /Device/Plc Logic/Application\n  /PLC2/Plc Logic/Application");
    const bad = await call("set_active_application", { application: "Application" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/Application names no application\(s\)\. Applications: \/Device\/Plc Logic\/Application, \/PLC2\/Plc Logic\/Application\. Give one by its full path/);
    // An .export of the first application's visualization, made while it is active.
    expect((await call("export_native", { paths: ["Visu_Main"], outline: "none" })).isError).toBe(false);
    const r = await call("set_active_application", { application: "PLC2" });
    expect(r.text).toMatch(/^Active application: \/PLC2\/Plc Logic\/Application\./);
    expect(r.text).toMatch(/\* \/PLC2\/Plc Logic\/Application/);
    expect((await call("get_project_tree")).text).toMatch(/PLC_PRG2/);
  });

  it("imports a file from the other application into the active one, and names it by its full path (issues.md #2)", async () => {
    const r = await call("import_native", { file: join(dir, "Two_native", "Visu_Main.export"), compile: false });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/under \/PLC2\/Plc Logic\/Application \(result ok\):\n\(The file was exported from \/Device\/Plc Logic\/Application, outside the active application: imported into the active application/);
    expect(r.text).toMatch(/- added Visu_Main \(visualization\)/);
    // The first application's Visu_Main is untouched: no backup was made, nothing was replaced there.
    expect(r.text).not.toMatch(/replaced|Backup/);
    expect((await call("set_active_application", { application: "/Device/Plc Logic/Application" })).text).toMatch(/^Active application: \/Device\/Plc Logic\/Application\./);
  });

  it("names the closest objects first when one isn't found (issues.md #23)", async () => {
    const r = await call("read_objects", { paths: ["Visu_Mian"] });
    expect(r.text).toMatch(/No object 'Visu_Mian' under Application\. Children there: Visu_Main, /);
    expect((await call("read_objects", { paths: ["Pump"] })).text).toMatch(/Children there: FB_Pump, /);
  });

  it("writes a declaration and an implementation from files (issues.md #15)", async () => {
    const decl = join(dir, "decl.st");
    const impl = join(dir, "impl.st");
    writeFileSync(decl, "﻿PROGRAM PLC_PRG\nVAR\n    nCount : INT;\n    nMore : INT;\nEND_VAR\n");
    writeFileSync(impl, "nCount := nCount + 2;\n");
    const r = await call("write_object", { path: "PLC_PRG", declarationFile: decl, implementationFile: impl });
    expect(r.text).toMatch(/Updated PLC_PRG \(declaration \+ implementation\)/);
    const read = (await call("read_objects", { paths: ["PLC_PRG"] })).text;
    expect(read).toContain("nMore : INT;");
    expect(read).toContain("nCount := nCount + 2;");
    expect(read).not.toContain("﻿");
    expect((await call("write_object", { path: "PLC_PRG", implementation: "x", implementationFile: impl })).text).toMatch(/Give implementation or implementationFile, not both/);
    expect((await call("write_object", { path: "PLC_PRG", implementationFile: join(dir, "nope.st") })).text).toMatch(/No file .*nope\.st \(implementationFile\)/);
  });

  it("says there are no editors to close without CODESYS's window", async () => {
    const r = await call("close_editors");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/CODESYS runs without its window: there are no editors to close/);
  });

  it("returns from close_project once CODESYS has released the project's lock file (issues.md #9)", async () => {
    const lock = join(dir, "Two.~u");
    writeFileSync(lock, "");
    expect((await call("save_project")).isError).toBe(false);
    expect((await call("close_project")).text).toBe("Project closed.");
    expect(existsSync(lock)).toBe(false);
    expect(readFileSync(project, "utf8")).toMatch(/PLC2/);
  });
});
