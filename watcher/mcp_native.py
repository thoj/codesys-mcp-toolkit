# -*- coding: utf-8 -*-
# CODESYS's native XML export and import (export_native / import_native): any object as an
# .export file, e.g. a visualization drawn by hand, to edit as text and import again.
#
# Checked in CODESYS V3.5 SP22 Patch 3 (Scripting 4.2):
# - export_native holds what PLCopenXML leaves out: a visualization's export_xml is an empty
#   PLCopenXML project, its export_native holds every element and property.
# - import_native under a parent matches an existing object by name. NativeImportResolve.replace
#   replaces it in place and keeps its GUID (frames that show it keep working); skip imports the
#   object as a copy with a new name (Visu_Test_1) and a new GUID. To leave an existing object
#   alone, the filter has to leave it out: filter(name, guid, type, path) with path the names
#   from the project root to the parent.
# - an object renamed in the file is imported as a new object with a new GUID.
# - ScriptProject.import_native imports at the project root (outside the application).
# - malformed XML raises and changes nothing.
# - element properties are stored by id: the CRC-32 of the property node's id in the property
#   view (m_StaticPosition.iX for Position.X). props walks the property trees of a
#   visualization's elements and returns node id -> property path, for the server's outline.
# - an element copied in the file with its VisualElementId imports, but the build then fails
#   ("non unique ids"): the server gives copies new ids before the import.
#
# Keep this file ASCII-only (IronPython 2.7 inside CODESYS).
import os

import mcp_ops
from mcp_ops import Ctx, OpError, _safe, chain_names, children, guid_of, kind_of, name_of
from mcp_compat import to_text

import scriptengine as se

VISU_TYPE = "f18bec89-9fef-401d-9953-2f11739a6808"
# Objects CODESYS adds by itself with the first visualization of an application.
KINDS = {
    VISU_TYPE: "visualization",
    "4d3fdb8f-ab50-4c35-9d3a-d4bb9bb9a628": "visualization manager",
    "8e687a04-7ca7-42d3-be06-fcbda676c5ef": "visualization style",
}


def _type_of(obj):
    return (to_text(_safe(lambda: obj.type)) or "").strip("{}").lower()


def _kind(c, obj):
    return KINDS.get(_type_of(obj)) or kind_of(obj, c.app_guid)


def _export_reporter(messages):
    """A NativeExportReporter that keeps what CODESYS couldn't write. None where scripting has
    no NativeExportReporter (the test engine)."""
    base = getattr(se, "NativeExportReporter", None)
    if base is None:
        return None

    class _Reporter(base):
        def skipped(self, type_name, value_name):
            messages.append("not exported: %s.%s" % (to_text(type_name), to_text(value_name)))

        def warn(self, message):
            messages.append(to_text(message))

        def cancel(self, message):
            messages.append("error: %s" % to_text(message))

    return _Reporter()


def _walk_nodes(node, out, depth):
    if depth > 8:
        return
    for i in range(node.ChildCount):
        ch = node.GetChild(i)
        nid, path = to_text(ch.Id), to_text(ch.Path)
        if nid and path and nid not in out:
            out[nid] = path
        _walk_nodes(ch, out, depth + 1)


def _visu_props(obj, seen, out):
    """Property node id -> property path for each kind of element in a visualization (and the
    elements grouped inside them). Best effort: nothing when the script driver isn't there."""
    elems = _safe(lambda: list(obj.visual_element_list))
    if not elems:
        return
    queue = [_safe(lambda e=e: e.ReadOnlyElement) for e in elems]
    while queue:
        ro = queue.pop()
        if ro is None:
            continue
        queue.extend(_safe(lambda: list(ro.GetAllSubElements()), None) or [])
        key = (to_text(_safe(lambda: ro.GetType().FullName, "")), to_text(_safe(lambda: ro.ElementName, "")))
        if key in seen:
            continue
        seen.add(key)
        root = _safe(lambda: ro.GetPropertyRootNode())
        if root is not None:
            _safe(lambda: _walk_nodes(root, out, 0))


def op_native_export(args):
    """Each item's object (with what is under it, unless recursive is false) to its own .export file."""
    c = Ctx()
    recursive = args.get("recursive") is not False
    out = []
    props = {}
    seen = set()
    for it in args.get("items") or []:
        path, f = it["path"], it["file"]
        try:
            obj = c.resolve(path)
            folder = os.path.dirname(f)
            if folder and not os.path.isdir(folder):
                os.makedirs(folder)
            if os.path.exists(f):
                os.remove(f)
            messages = []
            obj.export_native(f, recursive, reporter=_export_reporter(messages))
            if not os.path.isfile(f):
                raise OpError("codesys_error", "CODESYS wrote no file for %s." % path)
            row = {"path": c.path_of(obj), "kind": _kind(c, obj), "guid": guid_of(obj), "file": f, "bytes": os.path.getsize(f)}
            if messages:
                row["messages"] = messages
            out.append(row)
            if args.get("props"):
                visus = [obj] + (list(obj.get_children(True)) if recursive else [])
                for v in visus:
                    if _type_of(v) == VISU_TYPE:
                        _visu_props(v, seen, props)
        except OpError as e:
            out.append({"path": path, "error": e.message, "code": e.code})
        except Exception as e:
            out.append({"path": path, "error": to_text(e), "code": "codesys_error"})
    return {"objects": out, "props": props}


def _by_guid(c, guid):
    for o in c.proj.get_children(True):
        if guid_of(o) == guid:
            return o
    return None


def _safe_name(name):
    return "".join(ch if (ch.isalnum() or ch in "_.-") else "_" for ch in name)


def _import_handler(conflict, messages):
    """A NativeImportHandler: replace an existing object, or import a copy beside it (skip)."""
    base = getattr(se, "NativeImportHandler", None)
    resolve = getattr(se, "NativeImportResolve", None)
    if base is None or resolve is None:
        return None

    class _Handler(base):
        def conflict(self, name, existing, newguid):
            if conflict == "replace":
                return resolve.replace
            if conflict == "copy":
                return resolve.skip  # CODESYS then imports it as a copy with a new name
            messages.append({"severity": "warning", "text": "%s exists: import cancelled" % to_text(name)})
            return resolve.cancel

        def progress(self, name, pasted, exception):
            if exception is not None:
                messages.append({"severity": "error", "text": "%s: %s" % (to_text(name), to_text(exception))})

        def skipped(self, name):
            try:
                text = "/".join(to_text(n) for n in name)
            except TypeError:
                text = to_text(name)
            messages.append({"severity": "warning", "text": "skipped %s" % text})

    return _Handler()


def _abs_path(obj):
    return "/" + "/".join(chain_names(obj))


def _inside(obj, guid):
    """obj is the object with this GUID, or lies under it."""
    cur = obj
    for _ in range(64):
        if cur is None:
            return False
        if guid_of(cur) == guid:
            return True
        cur = _safe(lambda: cur.parent)
    return False


def _guids_under(objs):
    out = set()
    for o in objs:
        out.add(guid_of(o))
        for ch in _safe(lambda: list(o.get_children(True)), []) or []:
            out.add(guid_of(ch))
    return out


def _do_import(c, container, at_root, f, flt, handler):
    if at_root:
        return c.proj.import_native(filename=f, filter=flt, handler=handler)
    return container.import_native(f, flt, handler)


def op_native_import(args):
    """Import an .export file under a parent: the one named, else the active application. The
    object the file names as its parent (where it was exported from) is used only when it lies in
    the active application (a folder of it): a file from another application, or from a template
    made in one, must not replace objects there (issues.md #2). '/' is the project root."""
    c = Ctx()
    conflict = args.get("conflict") or "replace"
    if conflict not in ("replace", "copy", "skip"):
        raise OpError("bad_args", "conflict is replace, copy or skip.")
    f = args["file"]
    if not os.path.isfile(f):
        raise OpError("not_found", "No file %s." % f)
    parent = (args.get("parent") or "").strip()
    target = None
    exported_from = None
    if parent == "/":
        target = None
    elif parent:
        target = c.resolve(parent)
    else:
        origin = _by_guid(c, args["parent_guid"].strip("{}").lower()) if args.get("parent_guid") else None
        if origin is not None and c.app_guid and _inside(origin, c.app_guid):
            target = origin
        else:
            if origin is not None:
                exported_from = _abs_path(origin)
            target = c.app
    container = target if target is not None else c.proj
    at_root = container is c.proj

    names = set(n.lower() for n in (args.get("names") or []))
    before = set(guid_of(x) for x in children(container))
    existing = [x for x in children(container) if name_of(x).lower() in names]

    backups = []
    if args.get("backup_dir") and existing and conflict == "replace":
        if not os.path.isdir(args["backup_dir"]):
            os.makedirs(args["backup_dir"])
        for x in existing:
            bf = os.path.join(args["backup_dir"], "%s-%s.export" % (_safe_name(name_of(x)), args.get("stamp") or "backup"))
            x.export_native(bf, True)
            backups.append({"path": c.path_of(x), "file": bf})

    flt = None
    if conflict == "skip":
        taken = set(name_of(x).lower() for x in children(container))
        depth = 0 if at_root else len(chain_names(container))

        def flt(*a):
            # (name, guid, type, path); a top-level object of the file has the parent's path
            name, path = to_text(a[-4]), a[-1]
            try:
                plen = len(path)
            except TypeError:
                plen = depth
            return not (name.lower() in taken and plen == depth)

    closed = 0
    if existing and conflict == "replace":
        import mcp_ui
        closed = _safe(lambda: mcp_ui.close_editors_of(se, _guids_under(existing)), 0) or 0

    messages = []
    handler = _import_handler(conflict, messages)
    try:
        res = _do_import(c, container, at_root, f, flt, handler)
    except Exception as e:
        raise OpError("codesys_error", "CODESYS couldn't import %s: %s" % (os.path.basename(f), to_text(e)))

    # An object replaced must still be there. If it is gone, put its backup back once
    # (issues.md #1: CODESYS reported ok and the object was gone).
    lost = []
    if conflict == "replace":
        here = set(name_of(x).lower() for x in children(container))
        for x in existing:
            nm = name_of(x)
            if nm.lower() in here:
                continue
            backup = ([b["file"] for b in backups if b["path"] == c.path_of(x) or b["path"].lower().endswith(nm.lower())] or [None])[0]
            restored = False
            if backup:
                try:
                    _do_import(c, container, at_root, backup, None, _import_handler("replace", []))
                    restored = nm.lower() in set(name_of(y).lower() for y in children(container))
                except Exception as e:
                    messages.append({"severity": "error", "text": "restoring %s from %s: %s" % (nm, backup, to_text(e))})
            lost.append({"name": nm, "backup": backup, "restored": restored})
    lost_names = set(l["name"].lower() for l in lost)

    objects = []
    for x in children(container):
        g = guid_of(x)
        if g not in before:
            objects.append({"path": c.path_of(x), "kind": _kind(c, x), "status": "added"})
        elif name_of(x).lower() in names and conflict == "replace" and name_of(x).lower() not in lost_names:
            objects.append({"path": c.path_of(x), "kind": _kind(c, x), "status": "replaced"})
    out = {
        "result": to_text(res) if res is not None else None,
        "parent": "/" if at_root else _abs_path(container),
        "objects": objects,
        "backups": backups,
        "messages": messages,
        "saved": c.save_if(args),
    }
    if exported_from:
        out["exported_from"] = exported_from
    if closed:
        out["closed_editors"] = closed
    if lost:
        out["lost"] = lost
    return out


mcp_ops.OPS.update({
    "native.export": op_native_export,
    "native.import": op_native_import,
})
