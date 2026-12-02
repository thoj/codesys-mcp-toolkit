/**
 * Autosave, once per batch: inside a batch a change doesn't save the project (about 6 s each on a
 * large project: 32 deletes took 5.5 minutes); the batch saves once at its end (issues.md #12).
 */
import type { AppContext } from "./tools.js";

/** Whether a change saves the project now: autosave is on and no batch is running. In a batch, it notes the save for the batch's end. */
export function autosaveNow(ctx: AppContext): boolean {
  if (!ctx.autosave) return false;
  if (ctx.deferSave) {
    ctx.deferSave.pending = true;
    return false;
  }
  return true;
}
