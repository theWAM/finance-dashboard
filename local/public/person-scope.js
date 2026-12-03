// Shared per-person scope control (Phase 17 / T49) — extracted from
// dashboard.js's renderSwitch() + dashboard-render.js's `mine(owner)` filter,
// so every new multi-account page (Accounts, Reports, Recurring, Goals,
// Investments, Forecasting) gets the same default for free instead of each
// re-deriving it. Defaults to the last-selected person (`localStorage
// "currentUser"`, the existing convention — shared with the Ledger/This
// Paycheck's own person picker) with "Everyone" as an explicit opt-in, never
// the default. Renders nothing for a single-person household, same as today.
//
// dashboard.js itself is migrated onto this module (not just the new pages)
// so there is exactly one implementation of the rule.

const initials = (n) => (n || "?").trim().slice(0, 1).toUpperCase();

const CSS = `
.pscope { display: inline-flex; align-items: center; gap: 6px; }
.pscope .lbl { color: var(--muted); font-size: 12px; margin-right: 2px; }
.pscope button { display: inline-flex; align-items: center; gap: 6px; background: var(--panel-2); border: 1px solid var(--line); color: var(--muted); border-radius: 999px; padding: 4px 12px 4px 5px; cursor: pointer; font: inherit; }
.pscope button.everyone { padding: 5px 12px; }
.pscope button.on { border-color: var(--accent); color: var(--text); background: var(--accent-weak); }
.pscope .av { width: 20px; height: 20px; border-radius: 50%; overflow: hidden; background: var(--accent); color: var(--on-accent); display: grid; place-items: center; font-size: 10px; font-weight: 700; }
.pscope .av img { width: 100%; height: 100%; object-fit: cover; }
`;

function injectCSS() {
  if (document.getElementById("pscope-css")) return;
  const style = document.createElement("style");
  style.id = "pscope-css";
  style.textContent = CSS;
  document.head.appendChild(style);
}

/**
 * @param {Element} host
 * @param {object} opts
 * @param {Array<{id:string,name:string,avatar?:string}>} opts.people
 * @param {(id:string)=>void} [opts.onChange]
 * @returns {{ current: () => string, mine: (owner:string) => boolean,
 *   minePlan: (planTarget:object) => boolean, owners: (planTarget:object) => string[],
 *   render: () => void }}
 */
export function mountPersonScope(host, { people = [], onChange } = {}) {
  injectCSS();
  let current = new URLSearchParams(location.search).get("user") || localStorage.getItem("currentUser") || "";
  if (current && !people.some((p) => p.id === current)) current = "";

  const mine = (owner) => !current || owner === current || owner === "shared";

  // A plan target names its people in `data.owners` (an array, written by
  // plan.js's avatar picker) and keeps the legacy single `owner` column in
  // sync for compat. Resolving the two is the same rule dashboard-render.js
  // applies to scope its plan sections, lifted here (T54) so a page that
  // scopes plan_targets doesn't have to re-derive it — the same reason this
  // module exists for accounts.
  const owners = (pt) => {
    const ids = new Set(people.map((p) => p.id));
    const arr = pt && pt.data && pt.data.owners;
    if (Array.isArray(arr) && arr.length) return arr.filter((id) => ids.has(id));
    if (pt && pt.owner === "shared") return people.map((p) => p.id);
    if (pt && pt.owner && ids.has(pt.owner)) return [pt.owner];
    return [];
  };
  // In scope when it names the current person, or names everyone / no one.
  const minePlan = (pt) => { const ow = owners(pt); return !current || ow.length === 0 || ow.includes(current); };

  function render() {
    if (!host) return;
    if (people.length <= 1) { host.innerHTML = ""; return; }
    host.innerHTML = `<span class="lbl">View</span>`;
    const mk = (id, label, avatar) => {
      const b = document.createElement("button");
      b.className = (current === id ? "on " : "") + (id ? "" : "everyone");
      b.innerHTML = (id ? `<span class="av">${avatar ? `<img src="${avatar}" alt="">` : initials(label)}</span>` : "") + label;
      b.onclick = () => {
        current = id;
        if (id) localStorage.setItem("currentUser", id); else localStorage.removeItem("currentUser");
        window.dispatchEvent(new CustomEvent("userchange", { detail: { id } }));
        render();
        onChange?.(id);
      };
      host.appendChild(b);
    };
    mk("", "Everyone");
    for (const p of people) mk(p.id, p.name, p.avatar);
  }

  render();
  return { current: () => current, mine, minePlan, owners, render };
}
