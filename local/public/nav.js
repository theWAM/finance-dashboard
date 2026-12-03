// Left-sidebar nav (Phase 17 / T49) — self-mounting, same pattern as
// settings.js. Restyles the EXISTING `<nav class="nav">` element every page
// already has (does not create a new one, does not touch anything else in
// `<header>`) into a grouped left sidebar, and shifts `<header>`/`<main>`
// over to make room via a `body.has-sidebar` class.
//
// Why mutate the existing node instead of building a new one: every page's
// own script (app.js/paycheck.js/plan.js/csp.js/dashboard.js) still does
// `mountPlanNav(document.querySelector(".nav"), {...})` after this module
// runs, and `nav-plan.js` locates the Plan link with
// `navEl.querySelector('a[href="./plan.html"]')` — both keep working
// untouched as long as the node keeps the literal class `nav` and still
// contains that one anchor. This also means the published site (which does
// not load this module) is completely unaffected: its own static `.nav`
// markup and `docs/mock-api.js`'s rewrite of it need no changes.
//
// Each page's `<script type="module" src="./nav.js">` tag must appear BEFORE
// that page's own entry-script tag, so this mounts first and the later
// `mountPlanNav()` call finds the rebuilt nav (with the `./plan.html` link
// still present) rather than racing it.

const GROUPS = [
  {
    label: "Your ledger",
    items: [
      { href: "./", label: "Ledger" },
      { href: "./paycheck.html", label: "This Paycheck" },
    ],
  },
  {
    label: "Overview",
    items: [{ href: "./dashboard.html", label: "Dashboard" }],
  },
  {
    label: "Money",
    items: [
      { href: "./accounts.html", label: "Accounts" },
      { href: "./reports.html", label: "Reports" },
      { href: "./recurring.html", label: "Recurring" },
    ],
  },
  {
    label: "Planning",
    items: [
      { href: "./goals.html", label: "Goals" },
      { href: "./investments.html", label: "Investments" },
      { href: "./forecasting.html", label: "Forecasting" },
    ],
  },
  {
    // Exactly one link here (`./plan.html`) — nav-plan.js upgrades it into a
    // dropdown exposing both Plan targets and Spending Plan. A second,
    // separate `./csp.html` link would duplicate that dropdown's own entry.
    label: "Editors (local-only)",
    items: [{ href: "./plan.html", label: "Plan" }],
  },
];

const CSS = `
body.has-sidebar header, body.has-sidebar main { margin-left: 210px; }
.nav.sidebar {
  position: fixed; top: 0; left: 0; bottom: 0; width: 210px; z-index: 6;
  display: flex; flex-direction: column; gap: 0; align-items: stretch;
  padding: 14px 10px; overflow-y: auto;
  background: var(--panel); border-right: 1px solid var(--line);
}
.nav.sidebar .nsg { margin-bottom: 16px; }
.nav.sidebar .nsg-label { font-size: 10px; text-transform: uppercase; letter-spacing: .07em; color: var(--muted); padding: 0 10px; margin-bottom: 4px; }
.nav.sidebar a { display: block; margin-bottom: 1px; }
`;

function injectCSS() {
  if (document.getElementById("nav-sidebar-css")) return;
  const style = document.createElement("style");
  style.id = "nav-sidebar-css";
  style.textContent = CSS;
  document.head.appendChild(style);
}

function isActive(href) {
  const here = location.pathname.split("/").pop() || "index.html";
  const target = href === "./" ? "index.html" : href.replace(/^\.\//, "");
  return here === target;
}

export function mountSidebarNav() {
  const nav = document.querySelector("header .nav");
  if (!nav) return; // published site: no `.nav` to upgrade, or page opted out
  injectCSS();

  nav.classList.add("sidebar");
  nav.innerHTML = GROUPS.map((g) => {
    const items = g.items
      .map((it) => `<a href="${it.href}"${isActive(it.href) ? ' class="active"' : ""}>${it.label}</a>`)
      .join("");
    return `<div class="nsg"><div class="nsg-label">${g.label}</div>${items}</div>`;
  }).join("");

  document.body.classList.add("has-sidebar");
}

mountSidebarNav();
