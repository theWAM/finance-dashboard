// Per-action undo for staged edits. Each staging page (Ledger, Paycheck's
// debit/credit/rules, Goals, Forecasting) owns one stack per independent
// Save/Discard domain — see that page's clearPending()-equivalent, which
// should call .clear() alongside wiping its staged edits/dels/news.

export function createUndoStack({ max = 50 } = {}) {
  let stack = [];
  return {
    // key: an identifier (row id / tempId / array of tempIds) used only by
    // reconcile() to find this entry later — opaque to callers otherwise.
    push(label, undoFn, key) {
      stack.push({ label, undoFn, key });
      if (stack.length > max) stack.shift();
    },
    undo() {
      const a = stack.pop();
      if (!a) return null;
      a.undoFn();
      return a.label;
    },
    // Call when a MANUAL action already reverses a prior staged action (e.g.
    // clicking delete again to un-delete a row, or trashing a just-added
    // unsaved row) so the history doesn't keep a stale entry that would
    // later replay a restore against a row that's already different. If the
    // matching entry is the most recent action, its own restore logic runs
    // (so side-effects the forward action wiped, like pairing propagate/
    // unlink state, come back too) — returns true, and the caller should
    // skip its own manual-revert code. Otherwise the entry is just dropped
    // from wherever it sits in the stack and this returns false.
    reconcile(key) {
      const top = stack[stack.length - 1];
      if (top && top.key === key) { stack.pop(); top.undoFn(); return true; }
      const idx = stack.findIndex((e) => e.key === key);
      if (idx !== -1) stack.splice(idx, 1);
      return false;
    },
    canUndo() { return stack.length > 0; },
    clear() { stack = []; },
  };
}

// A small bubble anchored near the button that was clicked — distinct from
// the page's bottom-center #toast, which wouldn't read as tied to the click.
let flashTimer = null;
export function flashUndo(anchorEl, label) {
  let el = document.getElementById("undoFlash");
  if (!el) {
    el = document.createElement("div");
    el.id = "undoFlash";
    el.className = "undo-flash";
    document.body.appendChild(el);
  }
  const rect = anchorEl.getBoundingClientRect();
  el.textContent = `Undid "${label}"`;
  el.style.left = `${rect.left + window.scrollX}px`;
  el.style.top = `${rect.bottom + window.scrollY + 6}px`;
  el.classList.remove("show");
  void el.offsetWidth; // restart the transition if a flash is already showing
  el.classList.add("show");
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => el.classList.remove("show"), 1600);
}
