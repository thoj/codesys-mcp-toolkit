/**
 * export_native / import_native: any object as CODESYS's native XML (.export), to edit as text and
 * import again. Made for visualizations drawn by hand in CODESYS: export one, change texts,
 * variables, positions or elements in the XML, import it back in place. See watcher/mcp_native.py
 * for what CODESYS does on import, and native-xml.ts for the file's layout.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import * as z from "zod/v4";
import type { ActionContent, ActionResult, RegisterAction } from "../actions.js";
import type { AppContext } from "../tools.js";
import { autosaveNow } from "../autosave.js";
import { BridgeError } from "../bridge/bridge.js";
import { checkWellFormed, diffVisu, parseNative, propertyNames, renumberCopies, VISU_TYPE, visuOutline, type NativeObject } from "./native-xml.js";

export interface NativeDeps {
  /** A build of the application, as compile reports it. */
  compile: () => Promise<string>;
  /** Re-read the project's ST into the workspace cache after an import. */
  refresh: () => Promise<void>;
}

interface ExportRow {
  path: string;
  kind?: string;
  guid?: string;
  file?: string;
  bytes?: number;
  messages?: string[];
  error?: string;
  code?: string;
}

interface ImportReply {
  result: string | null;
  parent: string;
  objects: { path: string; kind: string; status: "added" | "replaced" }[];
  backups: { path: string; file: string }[];
  messages: { severity: string; text: string }[];
  saved?: boolean;
  /** The file's parent lies outside the active application: where it was exported from. */
  exported_from?: string;
  /** Editors of replaced objects closed in CODESYS's window before the import. */
  closed_editors?: number;
  /** Objects gone after the import, and whether their backup was put back. */
  lost?: { name: string; backup: string | null; restored: boolean }[];
}

const fileName = (s: string) => s.replace(/[^\w.-]+/g, "_");
/** The backup file name the watcher writes (mcp_native._safe_name). */
const backupName = (name: string, stamp: string) => `${name.replace(/[^\p{L}\p{N}_.-]/gu, "_")}-${stamp}.export`;

/** Property names from an export's _properties.txt (written by export_native), on top of the known ones. */
function namesFrom(dir: string): Map<number, string> {
  const names = propertyNames();
  try {
    for (const line of readFileSync(join(dir, "_properties.txt"), "utf8").split(/\r?\n/).slice(1)) {
      const m = /^(\d+)\s+(.+)$/.exec(line.trim());
      if (m) names.set(Number(m[1]), m[2]!);
    }
  } catch {
    /* no export written here yet */
  }
  return names;
}
const kb = (n = 0) => (n < 10_240 ? `${n} bytes` : `${Math.round(n / 1024)} KB`);
const stampNow = () => new Date().toISOString().replace(/[:.]/g, "-").replace(/Z$/, "");

export function registerNativeActions(reg: RegisterAction, ctx: AppContext, run: (fn: () => Promise<string>) => Promise<ActionResult>, deps: NativeDeps): void {
  const b = ctx.bridge;
  const abs = (p: string) => (isAbsolute(p) ? p : resolvePath(ctx.workspace, p));
  const nativeDir = (dir?: string) => {
    if (dir) return abs(dir);
    if (!ctx.project?.path) throw new Error("No project is open. Call open_project first.");
    return `${ctx.project.path.replace(/\.project$/i, "")}_native`;
  };

  reg(
    "export_native",
    {
      description:
        "Export objects as CODESYS's native XML (.export files), the format CODESYS's own Export uses: every kind of object, with everything in it. Made for visualizations drawn by hand in CODESYS: export one, edit the XML (texts, variables, positions, colours; copy or delete element blocks), then import_native puts it back in place. " +
        "PLCopenXML (read_objects) holds nothing of a visualization; this does. One file per object in dir (default <project>_native next to the project). " +
        "For a visualization the reply outlines its elements: type, name, position, and the properties with their ids. In the XML an element's properties are the VisualElemMemberList entries (Id and Value); the outline names each Id. dir/_properties.txt lists the ids of every property these elements have, for adding one an element doesn't list yet.",
      inputSchema: z.object({
        paths: z.array(z.string()).min(1).max(50).describe("Objects to export, e.g. ['Visu_Main'] or ['Visus/Visu_Pump']; a folder exports with what is in it"),
        dir: z.string().optional().describe("Folder to write to (default: <project>_native next to the project)"),
        recursive: z.boolean().optional().describe("Export what is under each object too (default true)"),
        outline: z.enum(["brief", "full", "none"]).optional().describe("A visualization's outline: brief (position, texts, variables; default), full (every property) or none"),
        inline: z.boolean().optional().describe("Also return the XML in the reply, for a client that can't read files (then send it back with import_native's xml)"),
        max_chars: z.number().int().positive().optional().describe("With inline: at most this many characters per file (default 100000)"),
      }),
      aliases: { path: "paths" },
    },
    async ({ paths, dir, recursive, outline = "brief", inline, max_chars }) =>
      run(async () => {
        const root = nativeDir(dir);
        await mkdir(root, { recursive: true });
        const used = new Map<string, number>();
        const items = paths.map((p) => {
          const parts = p.split("/").filter(Boolean);
          let base = fileName(parts[parts.length - 1] ?? p);
          if (used.has(base.toLowerCase())) base = fileName(parts.join("."));
          used.set(base.toLowerCase(), 1);
          return { path: p, file: join(root, `${base}.export`) };
        });
        const r = await b.call<{ objects: ExportRow[]; props: Record<string, string> }>("native.export", { items, recursive: recursive ?? true, props: outline !== "none" }, { timeoutMs: 300_000 });
        const names = propertyNames(r.props);
        const ok = r.objects.filter((o) => !o.error);
        const lines = [`Exported ${ok.length} of ${r.objects.length} object(s) to ${root}:`];
        const outlines: string[] = [];
        const inlined: string[] = [];
        for (const o of r.objects) {
          if (o.error) {
            lines.push(`- ${o.path}: ${o.code ? `${o.code}: ` : ""}${o.error}`);
            continue;
          }
          lines.push(`- ${o.path} (${o.kind}) -> ${o.file} (${kb(o.bytes)})${o.messages?.length ? `; CODESYS: ${o.messages.slice(0, 5).join("; ")}` : ""}`);
          const xml = readFileSync(o.file!, "utf8");
          if (outline !== "none") {
            for (const v of parseNative(xml).objects.filter((x) => x.typeGuid === VISU_TYPE)) outlines.push(visuOutline(v, { detail: outline, names }));
          }
          if (inline) {
            const max = max_chars ?? 100_000;
            inlined.push(`--- ${o.file}${xml.length > max ? ` (first ${max} of ${xml.length} characters)` : ""} ---\n${xml.slice(0, max)}`);
          }
        }
        if (Object.keys(r.props).length) {
          const list = [...names.entries()].sort((a, c) => a[1].localeCompare(c[1])).map(([id, path]) => `${String(id).padEnd(10)} ${path}`);
          writeFileSync(join(root, "_properties.txt"), `Property ids of the visualization elements exported here (Id in VisualElemMemberList -> property):\n${list.join("\n")}\n`, "utf8");
        }
        if (ok.length)
          lines.push(
            "Edit a file and import it with import_native {file}: an object of the same name is replaced in place (same GUID, so frames showing it keep working). An element copied in the file gets new ids on import. Change the object's Name in the file to import it as a new object instead.",
          );
        return [...lines, ...(outlines.length ? ["", ...outlines] : []), ...(inlined.length ? ["", ...inlined] : [])].join("\n");
      }),
  );

  reg(
    "import_native",
    {
      description:
        "Import CODESYS native XML (an .export file from export_native or CODESYS's Export, or the XML itself) into the open project. " +
        "An object of the same name under the parent is replaced in place, keeping its GUID (conflict 'replace', the default; its old version is kept as a backup file first); 'copy' imports a copy with a new name beside it; 'skip' leaves existing objects alone and imports only new ones. " +
        "parent defaults to the active application, or the folder of it the object was exported from (a file from another application goes into the active one, and the reply says so); '/' is the project root. The reply names the parent by its full path. " +
        "The XML is checked before CODESYS sees it, element blocks copied with their ids get new ones, and an editor showing a replaced object is closed first. An object that is gone after the import is put back from its backup, and the call fails. " +
        "For a visualization the reply lists what the file changes, element by element. Then compiles and returns a picture of it.",
      inputSchema: z.object({
        file: z.string().optional().describe("The .export file (absolute, or relative to the workspace)"),
        xml: z.string().optional().describe("The XML itself, instead of file"),
        parent: z.string().optional().describe("Object to import under, e.g. 'Visus' (default: the active application, or the folder of it the object came from; '/' for the project root)"),
        conflict: z.enum(["replace", "copy", "skip"]).optional().describe("An object of the same name exists: replace it (default), import a copy, or skip it"),
        compile: z.boolean().optional().describe("Compile afterwards (default true)"),
        backup: z.boolean().optional().describe("Export the objects it replaces first, to <project>_native/.backup (default true)"),
        picture: z.boolean().optional().describe("Return a picture of each visualization imported (default true)"),
      }),
    },
    async ({ file, xml, parent, conflict = "replace", compile = true, backup = true, picture = true }) => {
      const images: ActionContent[] = [];
      const r = await run(async () => {
        if ((file === undefined) === (xml === undefined)) throw new Error("Give either file or xml.");
        const source = file !== undefined ? abs(file) : "the XML given";
        if (file !== undefined && !existsSync(source)) throw new Error(`No file ${source}.`);
        const text = (file !== undefined ? readFileSync(source, "utf8") : xml!).replace(/^﻿/, "");
        const bad = checkWellFormed(text);
        if (bad) throw new Error(`${file !== undefined ? `The XML of ${source}` : "The XML given"} isn't well-formed: ${bad}. Nothing was imported.`);
        const roots = parseNative(text).objects.filter((o) => o.root);
        if (!roots.length) throw new Error(`${source} isn't a CODESYS native export: it names no object (an ExportFile with MetaObject entries is expected).`);
        const { xml: fixedXml, fixed } = renumberCopies(text);
        const parents = new Set(roots.map((o) => o.parentGuid ?? ""));
        const stamp = stampNow();
        const tmp = mkdtempSync(join(tmpdir(), "cmcp-import-"));
        const tmpFile = join(tmp, "import.export");
        writeFileSync(tmpFile, fixedXml, "utf8");
        const backupDir = join(nativeDir(), ".backup");
        // What the file changes in each visualization it replaces, from the backup the import writes first.
        const changes = (): string[] => {
          if (!backup || conflict !== "replace") return [];
          const names = namesFrom(nativeDir());
          const after = parseNative(fixedXml).objects.filter((o) => o.root && o.typeGuid === VISU_TYPE);
          const out: string[] = [];
          for (const o of after) {
            const bf = join(backupDir, backupName(o.name, stamp));
            if (!existsSync(bf)) continue;
            const before = parseNative(readFileSync(bf, "utf8")).objects.find((x: NativeObject) => x.root && x.name.toLowerCase() === o.name.toLowerCase());
            if (!before) continue;
            const d = diffVisu(before, o, names);
            const shown = d.slice(0, 40).map((l) => `  ${l}`);
            if (d.length > 40) shown.push(`  ... (${d.length - 40} more)`);
            out.push(d.length ? [`${o.name}: ${d.length} change(s)`, ...shown].join("\n") : `${o.name}: no element changes`);
          }
          return out;
        };
        let reply: ImportReply;
        try {
          reply = await b.call<ImportReply>(
            "native.import",
            {
              file: tmpFile,
              ...(parent ? { parent } : parents.size === 1 && [...parents][0] ? { parent_guid: [...parents][0] } : {}),
              conflict,
              names: roots.map((o) => o.name),
              ...(backup && conflict === "replace" ? { backup_dir: backupDir, stamp } : {}),
              save: autosaveNow(ctx),
            },
            { timeoutMs: 300_000 },
          );
        } catch (e) {
          const what = changes();
          if (e instanceof BridgeError && what.length) throw new Error([`${e.code}: ${e.message}`, "What the file changes (look there first):", ...what].join("\n"));
          throw e;
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
        const errors = reply.messages.filter((m) => m.severity === "error");
        const lines: string[] = [];
        const msgs = reply.messages.map((m) => `\n- ${m.severity}: ${m.text}`).join("");
        // First: an object the import lost (put back from its backup if it could be). Never report it as replaced.
        if (reply.lost?.length) {
          const what = reply.lost.map((l) => `${l.name}: ${l.restored ? `put back from ${l.backup}` : l.backup ? `NOT restored; its backup is ${l.backup}` : "NOT restored, and there is no backup"}`);
          throw new Error(`CODESYS reported ${reply.result ?? "ok"}, but after importing ${source} under ${reply.parent} these objects were gone: ${what.join("; ")}.${msgs}`);
        }
        if (!reply.objects.length) {
          const why = conflict === "skip" ? ` Every object in it (${roots.map((o) => o.name).join(", ")}) already exists under ${reply.parent}; conflict 'replace' or 'copy' imports it anyway.` : "";
          if (conflict !== "skip" || errors.length) throw new Error(`CODESYS imported nothing from ${source} (result ${reply.result ?? "unknown"}).${msgs}`);
          return `Nothing imported from ${source}.${why}`;
        }
        lines.push(`Imported ${source} under ${reply.parent} (result ${reply.result ?? "unknown"}):`);
        if (reply.exported_from) lines.push(`(The file was exported from ${reply.exported_from}, outside the active application: imported into the active application. Pass parent to choose another place.)`);
        for (const o of reply.objects) lines.push(`- ${o.status} ${o.path} (${o.kind})`);
        if (reply.closed_editors) lines.push(`Closed ${reply.closed_editors} editor(s) of the replaced object(s) in the CODESYS window first.`);
        lines.push(...changes());
        if (reply.backups.length) lines.push(`Backup of what was replaced: ${reply.backups.map((x) => x.file).join(", ")} (import_native it to go back).`);
        if (fixed.length) lines.push(`Gave ${fixed.length} copied element(s) their own id: ${fixed.slice(0, 8).map((f) => `${f.object}${f.identifier ? ` '${f.identifier}'` : ""} ${f.from} -> ${f.to}`).join(", ")}.`);
        if (reply.messages.length) lines.push(`CODESYS said: ${reply.messages.slice(0, 10).map((m) => `${m.severity}: ${m.text}`).join("; ")}`);
        if (reply.saved) lines.push("Project saved.");
        for (const o of reply.objects) ctx.cache?.touch(o.path, o.status === "added" ? "create" : "write");
        try {
          await deps.refresh();
        } catch {
          /* the cache is best effort */
        }
        if (compile) lines.push(await deps.compile());
        if (picture) {
          for (const o of reply.objects.filter((x) => x.kind === "visualization").slice(0, 4)) {
            const dir = mkdtempSync(join(tmpdir(), "cmcp-visu-"));
            const png = join(dir, "visu.png");
            try {
              await b.call("visu.render", { object: o.path, path: png }, { timeoutMs: 60_000 });
              images.push({ type: "image", data: readFileSync(png).toString("base64"), mimeType: "image/png" });
              lines.push(`Picture: ${o.path}.`);
            } catch (e) {
              lines.push(`No picture of ${o.path}: ${(e as Error).message}`);
            } finally {
              rmSync(dir, { recursive: true, force: true });
            }
          }
        }
        return lines.filter(Boolean).join("\n");
      });
      return { ...r, content: [...images, ...r.content] };
    },
  );
}
