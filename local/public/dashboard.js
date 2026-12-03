// Local Dashboard (Phase 17 / T58) — pulls the household's people, accounts,
// transactions and plan targets from the API and hands them to the shared
// widget-grid renderer. Read-only: the per-widget numbers that used to be
// editable here (plan targets) now have a real editor on Goals (T54).

import { renderDashboard } from "/shared/dashboard-render.js";
import { mountPlanNav } from "./nav-plan.js";
import { mountPersonScope } from "./person-scope.js";

mountPlanNav(document.querySelector(".nav"), { view: null });

async function api(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `${res.status} ${res.statusText}`);
  return res.json();
}

let people = [], accounts = [], transactions = [], planTargets = [];
let scope = null;

function draw() {
  renderDashboard(document.querySelector("#dashRoot"), {
    people, accounts, transactions, planTargets, currentUser: scope.current(),
  });
}

async function load() {
  const root = document.querySelector("#dashRoot");
  try {
    const [pRes, aRes, ptRes, tRes] = await Promise.all([
      api("/api/people"), api("/api/accounts"), api("/api/plan-targets"), api("/api/transactions"),
    ]);
    people = pRes.people; accounts = aRes.accounts; planTargets = ptRes.plan_targets; transactions = tRes.transactions;
    if (!scope) scope = mountPersonScope(document.querySelector("#personScope"), { people, onChange: draw });
    else scope.render();
    draw();
  } catch (e) {
    root.innerHTML = `<p class="muted">Failed to load: ${e.message}</p>`;
  }
}

load();
