/** CODESYS starts with the first action that needs it, and --project is opened then. */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { ChangeStore } from "../src/codesys/changes.js";
import { ProjectCache } from "../src/codesys/cache.js";
import { createServer } from "../src/server.js";
import type { AppContext } from "../src/tools.js";
import { fakeBridge, fakeProjectFile, tempDir, viaCodesys } from "./helpers.js";

const opened: { client: Client; ctx: AppContext }[] = [];

async function connect(extra: Partial<AppContext> = {}) {
  const ctx: AppContext = { bridge: fakeBridge({ staleHeartbeatMs: 30_000, hungGraceMs: 10_000 }), autosave: true, workspace: tempDir(), startWaitMs: 20_000, changes: new ChangeStore(tempDir("cmcp-cps-")), cache: new ProjectCache(), ...extra };
  const server = createServer(ctx);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  opened.push({ client, ctx });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool(viaCodesys(name, args))) as { content: { type: string; text?: string }[]; isError?: boolean };
    return { text: r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"), isError: !!r.isError };
  };
  return { ctx, call };
}

afterEach(async () => {
  for (const { client, ctx } of opened.splice(0)) {
    await client.close();
    await ctx.bridge.stop();
  }
});

describe("lazy start", () => {
  it("doesn't start CODESYS for actions that don't need it, and starts it for one that does", async () => {
    const { ctx, call } = await connect();
    await call("help");
    await call("hmi_template", { kind: "overview" });
    const status = await call("codesys_status");
    expect(status.text).toMatch(/Bridge: not started yet\. CODESYS starts with the first action that needs it/);
    expect(ctx.bridge.health().state).toBe("stopped");
    const tree = await call("get_project_tree");
    expect(tree.text).toMatch(/No project is open/);
    expect(ctx.bridge.health().state).toBe("ready");
    expect((await call("codesys_status")).text).toMatch(/Bridge: ready \/ healthy/);
  }, 60_000);

  it("opens --project once, with the first action that needs CODESYS", async () => {
    const project = fakeProjectFile();
    const { ctx, call } = await connect({ startupProject: project });
    expect((await call("codesys_status")).text).toContain(`and then opens ${project} (--project)`);
    expect(ctx.bridge.health().state).toBe("stopped");
    const tree = await call("get_project_tree");
    expect(tree.isError).toBe(false);
    expect(tree.text).toMatch(/PLC_PRG +\[program\]/);
    expect(ctx.startupProject).toBeUndefined();
    expect(ctx.project?.path).toBe(project);
    expect((await call("checkpoint")).text).toMatch(/session-start/);
    expect((await call("codesys_status")).text).toContain(`Project (last opened): ${project}`);
  }, 60_000);

  it("doesn't open --project first when open_project asks for another one", async () => {
    const other = fakeProjectFile();
    const { ctx, call } = await connect({ startupProject: fakeProjectFile() });
    expect((await call("open_project", { path: other })).text).toContain(`Opened: ${other}`);
    expect(ctx.startupProject).toBeUndefined();
    expect(ctx.project?.path).toBe(other);
  }, 60_000);

  it("says which --project couldn't be opened", async () => {
    const missing = `${tempDir()}\\Missing.project`;
    const { call } = await connect({ startupProject: missing });
    const r = await call("get_project_tree");
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`--project ${missing} couldn't be opened`);
  }, 60_000);
});
