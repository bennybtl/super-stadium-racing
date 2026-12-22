/**
 * Undo/redo stack for the track editor.
 *
 * Snapshots are opaque strings: `serialize` produces one, `restore` consumes
 * one. EditorController owns what a snapshot contains (track name / size /
 * terrain / features / wear) and how restoring one rebuilds every gizmo — this
 * class only manages the two stacks and the burst coalescing that keeps
 * continuous operations (slider drags, WASD nudge) from flooding history.
 *
 * An undo entry is the state *before* an edit, so callers save() first and
 * mutate after — for continuous edits too.
 */
export class EditorHistory {
  /**
   * @param {object} o
   * @param {() => string} o.serialize       snapshot the current editable state
   * @param {(snap: string) => void} o.restore  apply a snapshot
   * @param {number} [o.maxDepth=50]          undo entries kept (oldest dropped)
   * @param {number} [o.debounceMs=400]       silence that ends a debounced burst
   */
  constructor({ serialize, restore, maxDepth = 50, debounceMs = 400 }) {
    this._serialize = serialize;
    this._restore = restore;
    this._maxDepth = maxDepth;
    this._debounceMs = debounceMs;
    this._undo = [];
    this._redo = [];
    this._burstTimer = null; // non-null while a debounced burst is open
  }

  /**
   * Push the current state as an undo entry, clearing the redo stack.
   * `debounce=true` coalesces a burst of calls into one entry: the state at the
   * first call. The burst ends after `debounceMs` without another call.
   */
  save(debounce = false) {
    const inBurst = this._burstTimer !== null;
    this._endBurst();
    if (debounce) {
      this._burstTimer = setTimeout(() => { this._burstTimer = null; }, this._debounceMs);
      if (inBurst) return;
    }
    this._commit();
  }

  _endBurst() {
    clearTimeout(this._burstTimer);
    this._burstTimer = null;
  }

  _commit() {
    const snap = this._serialize();
    // Don't stack a no-op edit.
    if (this._undo.length && this._undo[this._undo.length - 1] === snap) return;
    this._undo.push(snap);
    if (this._undo.length > this._maxDepth) this._undo.shift();
    this._redo = [];
  }

  undo() {
    this._endBurst();
    const current = this._serialize();
    // Skip entries whose edit changed nothing, so undo always does something.
    while (this._undo.length && this._undo[this._undo.length - 1] === current) this._undo.pop();
    if (this._undo.length === 0) return;
    this._redo.push(current);
    this._restore(this._undo.pop());
  }

  redo() {
    this._endBurst();
    if (this._redo.length === 0) return;
    this._undo.push(this._serialize());
    this._restore(this._redo.pop());
  }

  /** Drop all history and any open burst. */
  reset() {
    this._endBurst();
    this._undo = [];
    this._redo = [];
  }

  get undoDepth() { return this._undo.length; }
  get redoDepth() { return this._redo.length; }
}
