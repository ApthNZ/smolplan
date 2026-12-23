"use strict";

const COL = 46; // must match --col in app.css

let state = null;
let view = "portfolio";
let showArchived = false;
let teamFilter = null; // team id, or null for every team
let search = ""; // text to find in an initiative's name or reference; "" shows all
let importResult = null; // summary of the last successful import
let monthFrom = null; // narrowed display window; null means the whole horizon
let monthTo = null;
let exportCsv = null; // the export, as the server renders it; null means refetch
let exportPending = false;
let undoing = false; // one undo at a time, however hard Ctrl+Z is held

// --- helpers -----------------------------------------------------------------

const $ = (sel) => document.querySelector(sel);

function el(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "style") node.style.cssText = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    node.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return node;
}

// replaceChildren() turns a null argument into the text "null", unlike el(),
// which skips it. Conditional children are everywhere in this file, so nothing
// calls replaceChildren directly — tests/test_security.py enforces that.
function setChildren(node, ...kids) {
  node.replaceChildren(
    ...kids.flat().filter((kid) => kid != null && kid !== false)
  );
}

const fte = (h) => (h / 100).toFixed(2);
const parseFte = (text) => {
  const value = parseFloat(text);
  return Number.isFinite(value) ? Math.round(value * 100) : null;
};

const mIndex = (m) => {
  const [y, mo] = m.split("-").map(Number);
  return y * 12 + mo - 1;
};
const mFrom = (i) =>
  `${String(Math.floor(i / 12)).padStart(4, "0")}-${String((i % 12) + 1).padStart(2, "0")}`;
const monthAdd = (month, n) => mFrom(mIndex(month) + n);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// The year on every column, not just on January. A plan that runs across two
// or three years is the normal case, and working out which year a column is in
// by counting back to the last January is not reading, it is arithmetic.
function monthLabel(m) {
  const [year, mo] = m.split("-");
  return `${MONTHS[Number(mo) - 1]} ${year.slice(2)}`;
}

// The same two pieces, for the timeline header, where the year is set smaller
// and muted so a column still reads as its month first.
function monthParts(m) {
  const [year, mo] = m.split("-");
  return [MONTHS[Number(mo) - 1], year.slice(2)];
}

// Unambiguous form, for dropdowns and tooltips where there is room.
function monthLong(m) {
  const [year, mo] = m.split("-");
  return `${MONTHS[Number(mo) - 1]} ${year}`;
}

// A dropdown of months reads as names, but its values stay YYYY-MM, because
// that is what the API takes.
function monthOptions(list, chosen) {
  return list.map((m) =>
    el("option", m === chosen ? { value: m, selected: true } : { value: m }, monthLong(m))
  );
}

// The longest an initiative can run: offsets 0..119, which is as far as the
// server will store demand.
const MAX_MONTHS = 120;

// `kind` defaults to an error, because that is what every existing caller is
// reporting. Confirmations pass "note" so that a message saying a thing worked
// does not arrive in the colour reserved for one that did not.
function toast(message, kind = "error") {
  const box = $("#toast");
  box.textContent = message;
  box.className = kind === "note" ? "note" : "";
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (box.hidden = true), 4000);
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const detail = data && data.detail;
    throw new Error(typeof detail === "string" ? detail : `${method} ${path} failed`);
  }
  return data;
}

// Every path that replaces the plan goes through here. The export preview is
// fetched from the server and kept, so it has to be dropped whenever the thing
// it was built from moves on — and "whenever" is easier to get right in one
// place than at six call sites. tests/test_frontend.py enforces the funnel.
function setState(next) {
  state = next;
  exportCsv = null;
  return next;
}

async function send(method, path, body) {
  try {
    setState(await api(method, path, body));
    render();
  } catch (err) {
    toast(err.message);
  }
}

// --- undo --------------------------------------------------------------------

// The stack lives on the server, because that is where the plan lives: every
// change already round-trips, and a snapshot taken beside the write can put
// back a deleted team with its supply, reserves and demand intact — which no
// inverse operation written in here could do. It also means a second tab, and
// a reloaded page, undo the same history rather than each keeping their own.

async function undoLast() {
  if (undoing) return;
  const depth = (state && state.undo && state.undo.depth) || 0;
  if (!depth) {
    toast("Nothing left to undo.");
    return;
  }
  undoing = true;
  try {
    const data = setState(await api("POST", "/api/undo"));
    // The drawer may be showing an initiative that has just stopped existing.
    closeDrawer();
    render();
    toast(`Undone: ${data.undone}`, "note");
  } catch (err) {
    toast(err.message);
  } finally {
    undoing = false;
  }
}

function renderUndo() {
  const button = $("#undo");
  const { depth, label } = (state && state.undo) || { depth: 0, label: null };
  button.disabled = !depth;
  button.title = depth
    ? `Undo: ${label} \u2014 Ctrl+Z, ${depth} step${depth === 1 ? "" : "s"} available`
    : "Nothing to undo";
  setChildren(
    button,
    el("span", {}, "\u21b6 Undo"),
    depth ? el("i", { class: "count" }, depth) : null
  );
}

// Ctrl+Z inside a text box is the browser undoing what is being typed, and
// taking that away to undo the plan instead would be worse than having no
// shortcut at all. Shift+Ctrl+Z is conventionally redo, which does not exist
// here, so it is left alone rather than quietly treated as another undo.
function isTyping(node) {
  return !!(
    node &&
    (node.isContentEditable ||
      (node.closest && node.closest("input, textarea, select")))
  );
}

function drawer(...content) {
  setChildren($("#drawer-body"), ...content);
  $("#drawer").hidden = false;
}
const closeDrawer = () => ($("#drawer").hidden = true);

// The months on screen. Narrowing this is a view filter and nothing more: the
// engine still allocates over the full horizon, so hiding months can never
// change a status. That is why the range lives here and not in the API.
function visibleMonths() {
  const all = state.months;
  if (!all.length) return all;
  const first = monthFrom && all.includes(monthFrom) ? all.indexOf(monthFrom) : 0;
  const last = monthTo && all.includes(monthTo) ? all.indexOf(monthTo) : all.length - 1;
  return first <= last ? all.slice(first, last + 1) : all;
}

const rangeIsNarrowed = () => visibleMonths().length < state.months.length;

const teamName = (id) => (state.teams.find((t) => t.id === id) || {}).name || `Team ${id}`;
const shortfallTeams = (initiative) =>
  (initiative.shortfall_teams || []).map(teamName).sort();
const cellAt = (teamId, month) => state.cells[`${teamId}|${month}`];

// Hues chosen to stay clear of the green and red used for status.
const HUES = [210, 265, 320, 30, 190, 250, 340, 160];
const hueFor = (id) => HUES[Math.max(0, state.teams.findIndex((t) => t.id === id)) % HUES.length];
const byTeamOrder = (a, b) =>
  state.teams.findIndex((t) => t.id === a) - state.teams.findIndex((t) => t.id === b);

function teamTag(teamId) {
  return el(
    "span",
    {
      class: `tag ${teamFilter === teamId ? "on" : ""}`,
      style: `--h:${hueFor(teamId)}`,
      title:
        teamFilter === teamId
          ? "Showing this team only. Click to show all."
          : `Show only ${teamName(teamId)}`,
      onclick: (event) => {
        event.stopPropagation();
        teamFilter = teamFilter === teamId ? null : teamId;
        render();
      },
    },
    teamName(teamId)
  );
}

function tagStrip(teamIds) {
  const ids = [...new Set(teamIds)].sort(byTeamOrder);
  const shown = ids.slice(0, 3);
  return el(
    "span",
    { class: "tags", title: ids.map(teamName).join(", ") },
    shown.map(teamTag),
    ids.length > shown.length
      ? el("span", { class: "muted", style: "font-size:10px" }, `+${ids.length - shown.length}`)
      : null
  );
}

const initiativeTeams = (initiative) => initiative.demand.map((d) => d.team_id);
const reserveTeams = (reserve) => Object.keys(reserve.lines).map(Number);
const drawsOnFilteredTeam = (teamIds) => teamFilter === null || teamIds.includes(teamFilter);

// The reference is searched as well as the name, because an issue key is often
// the thing someone has in hand when they come looking.
const searchText = () => search.trim().toLowerCase();
const matchesSearch = (initiative) =>
  !searchText() ||
  [initiative.name, initiative.reference].some((text) =>
    (text || "").toLowerCase().includes(searchText())
  );

// render() rebuilds the whole view, so the box being typed into is replaced on
// every keystroke. The focus and the caret are put back on its successor, or
// the second letter typed would go nowhere.
function setSearch(value, caret) {
  search = value;
  render();
  const box = $("#view input.search");
  if (!box) return;
  box.focus();
  box.setSelectionRange(caret.start, caret.end, caret.direction || "none");
}

function searchBox() {
  const update = (e) =>
    setSearch(e.target.value, {
      start: e.target.selectionStart,
      end: e.target.selectionEnd,
      direction: e.target.selectionDirection,
    });
  return el("input", {
    type: "search",
    class: "search",
    placeholder: "Find an initiative",
    title: "Show only initiatives whose name or reference contains this",
    "aria-label": "Find an initiative by name or reference",
    value: search,
    // Rebuilding the box mid-composition would throw away a half-entered
    // character from an input method, so wait for it to be committed.
    oninput: (e) => !e.isComposing && update(e),
    oncompositionend: update,
    onkeydown: (e) => {
      // Escape empties the box first and closes the drawer only once it is
      // empty, so one press does one thing and neither is out of reach.
      if (e.key !== "Escape" || !e.target.value) return;
      e.preventDefault();
      e.stopPropagation();
      setSearch("", { start: 0, end: 0 });
    },
  });
}

// --- the width of the initiative column --------------------------------------

// A long name and a row of team tags compete for the same space, and which one
// deserves it depends on the plan rather than on the app — so the divider
// between the list and the timeline is draggable. Like the drawer's wide mode
// and the month window, the width is a per-browser preference and lives in
// localStorage; reads and writes are guarded, because a browser set to block
// site data throws on access rather than returning null.
const SIDE_WIDTH = "smolplan.sideWidth";
const SIDE_DEFAULT = 300;
const SIDE_MIN = 140;
const SIDE_MAX = 900;

function sideWidth() {
  const set = parseInt(document.documentElement.style.getPropertyValue("--side"), 10);
  return Number.isFinite(set) ? set : SIDE_DEFAULT;
}

function setSideWidth(px, remember = true) {
  // Leave room for the timeline whatever the window size: dragging the divider
  // past the right edge would otherwise hide the plan it exists to sit beside.
  // Measured off the window rather than the plan element so this also holds on
  // the first paint, before anything is in the document.
  const max = Math.max(SIDE_MIN, Math.min(SIDE_MAX, window.innerWidth - 220));
  const width = Math.min(Math.max(Math.round(px), SIDE_MIN), max);
  document.documentElement.style.setProperty("--side", `${width}px`);
  if (!remember) return;
  try {
    localStorage.setItem(SIDE_WIDTH, String(width));
  } catch (err) {
    /* the width still holds for this visit */
  }
}

function loadSideWidth() {
  let saved = null;
  try {
    saved = parseInt(localStorage.getItem(SIDE_WIDTH), 10);
  } catch (err) {
    saved = null;
  }
  if (Number.isFinite(saved)) setSideWidth(saved, false);
}

function sideGrip() {
  const grip = el("div", {
    class: "side-grip",
    role: "separator",
    "aria-orientation": "vertical",
    "aria-label": "Width of the rank and initiative column",
    tabindex: "0",
    title: "Drag to set the width of the initiative column. Double-click to reset.",
  });

  grip.addEventListener("pointerdown", (event) => {
    // Without this the browser starts a text selection, and the row beneath the
    // pointer is draggable, so the drag would be handed to the reorder instead.
    event.preventDefault();
    const plan = grip.parentElement;
    const startX = event.clientX;
    const startWidth = sideWidth();

    const onMove = (e) => setSideWidth(startWidth + (e.clientX - startX), false);

    const onUp = () => {
      grip.releasePointerCapture(event.pointerId);
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      plan.classList.remove("resizing");
      setSideWidth(sideWidth());  // one write when it settles, not one per pixel
    };

    plan.classList.add("resizing");
    grip.setPointerCapture(event.pointerId);
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
  });

  grip.addEventListener("dblclick", () => setSideWidth(SIDE_DEFAULT));

  grip.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === "ArrowLeft") setSideWidth(sideWidth() - step);
    else if (e.key === "ArrowRight") setSideWidth(sideWidth() + step);
    else if (e.key === "Home") setSideWidth(SIDE_DEFAULT);
    else return;
    e.preventDefault();
  });

  return grip;
}

// --- portfolio ---------------------------------------------------------------

function renderPortfolio() {
  // A team can be deleted while its filter is active.
  if (teamFilter !== null && !state.teams.some((t) => t.id === teamFilter)) teamFilter = null;

  const months = visibleMonths();
  const width = months.length * COL;
  const visible = state.initiatives.filter(
    (i) =>
      (showArchived || !i.archived) &&
      drawsOnFilteredTeam(initiativeTeams(i)) &&
      matchesSearch(i)
  );
  // The search finds initiatives. Reserves and the capacity rows belong to
  // teams, not to any one initiative, so they stay whatever it says.
  const reserves = state.reserves.filter((r) => drawsOnFilteredTeam(reserveTeams(r)));

  const side = el("div", { class: "side" }, el("div", { class: "head" }, "Rank and initiative"));
  const track = el("div", { class: "tl", style: `width:${width}px` });

  track.append(
    el(
      "div",
      { class: "tl-head" },
      months.map((m) =>
        el(
          "div",
          {
            class: [
              Number(m.slice(5)) === 1 ? "q1" : "",
              m === state.settings.current_month ? "now" : "",
            ].join(" "),
            title: monthLong(m),
          },
          monthParts(m)[0],
          el("i", { class: "yr" }, monthParts(m)[1])
        )
      )
    )
  );

  // Supply, then reserves, then what is left. The last of those is the ceiling
  // an initiative has to fit under before any other initiative competes for it,
  // which is what makes it useful when deciding where something can move.
  const includedTeams = state.teams.filter((t) => teamFilter === null || t.id === teamFilter);

  // `usedFor` is what has been consumed by the time this row is reached, and
  // drives the shading: green while there is room, red once there is none.
  // The same ramp as the capacity heatmap, so the two views agree.
  function capacityRow(label, hint, valueFor, usedFor, tall) {
    side.append(
      el(
        "div",
        { class: `side-row summary${tall ? " tall" : ""}`, title: hint },
        el("span", { class: "rank" }, "—"),
        el("span", { class: "name" }, label),
        tagStrip(includedTeams.map((t) => t.id))
      )
    );
    const row = el("div", { class: `tl-row${tall ? " tall" : ""}` });
    const grid = el("div", { class: "grid" });
    for (const month of months) {
      let total = 0;
      let supply = 0;
      let used = 0;
      let known = false;
      for (const team of includedTeams) {
        const cell = cellAt(team.id, month);
        if (!cell) continue;
        if (cell.has_supply_row) known = true;
        total += valueFor(cell);
        supply += cell.supply;
        used += usedFor ? usedFor(cell) : 0;
      }
      const over = supply === 0 && used > 0;
      const fraction = supply ? used / supply : over ? 1 : 0;
      const shade = usedFor && known ? utilisationHue(fraction) : null;
      const percent = !known ? "—" : over ? ">100%" : `${Math.round(fraction * 100)}%`;

      grid.append(
        el(
          "i",
          {
            class: Number(month.slice(5)) === 1 ? "q1" : "",
            style: shade === null ? "" : `--u:${shade}`,
            title: tall && known ? `${percent} of supply used, ${fte(total)} left` : "",
          },
          // No supply row anywhere is not the same as a supply of zero (R9).
          tall
            ? el(
                "span",
                { class: "stacked" },
                el("span", { class: "pct" }, percent),
                el("span", { class: "amount" }, known ? fte(total) : "")
              )
            : el("span", { class: "reserve-cell" }, known ? fte(total) : "—")
        )
      );
    }
    row.append(grid);
    track.append(row);
  }

  const acrossTeams =
    teamFilter === null && state.teams.length > 1
      ? " Summed across every team, so it cannot be compared against one team's "
        + "demand — filter to a team for the figure that actually constrains it."
      : "";

  capacityRow(
    "Supply",
    "Total FTE available before anything is taken out of it." + acrossTeams,
    (cell) => cell.supply
  );

  // Reserves are pinned at the top and cannot be dragged.
  for (const reserve of reserves) {
    side.append(
      el(
        "div",
        { class: "side-row reserve" },
        el("span", { class: "rank" }, "—"),
        el("span", { class: "name" }, reserve.name),
        tagStrip(reserveTeams(reserve))
      )
    );
    const row = el("div", { class: "tl-row" });
    const grid = el("div", { class: "grid" });
    for (const month of months) {
      // With a team filter on, a reserve row shows that team's draw rather
      // than the total across every team.
      let total = 0;
      for (const teamId of Object.keys(reserve.lines)) {
        if (teamFilter !== null && Number(teamId) !== teamFilter) continue;
        total += reserve.lines[teamId][month] || 0;
      }
      grid.append(
        el(
          "i",
          { class: Number(month.slice(5)) === 1 ? "q1" : "" },
          el("span", { class: "reserve-cell" }, total ? fte(total) : "")
        )
      );
    }
    row.append(grid);
    track.append(row);
  }

  capacityRow(
    "Supply after reserves",
    "What initiatives compete for: supply minus reserves, clamped at zero (R10). "
      + "Nothing can fit in a month where this is less than it needs, whatever "
      + "its rank." + acrossTeams
      + " Shaded green while there is room and red once the reserves have taken it all.",
    (cell) => Math.max(0, cell.supply - cell.reserved),
    (cell) => cell.reserved
  );

  for (const initiative of visible) {
    side.append(sideRow(initiative));
    track.append(timelineRow(initiative, months));
  }

  if (searchText() && !visible.length) {
    side.append(
      el(
        "div",
        { class: "side-row" },
        el("span", { class: "muted" }, `No initiative matches “${search.trim()}”.`)
      )
    );
    track.append(el("div", { class: "tl-row" }));
  }

  capacityRow(
    "Supply after initiatives",
    "What is still unspent once the green initiatives above have taken their "
      + "share. Red ones are not counted, because a red initiative consumes "
      + "nothing (R4) — so this is headroom you can actually plan into."
      + acrossTeams
      + " Shaded green while there is room and red once nothing is left.",
    (cell) => cell.free,
    (cell) => cell.reserved + cell.allocated,
    true
  );

  // Only with a team filter on: without one, an empty plan would be told that
  // nothing draws on "Team null". With a search on, the row above already says
  // why the list is empty, and this would blame the team instead.
  if (teamFilter !== null && !searchText() && !visible.length && !reserves.length) {
    side.append(
      el(
        "div",
        { class: "side-row" },
        el("span", { class: "muted" }, `Nothing draws on ${teamName(teamFilter)}.`)
      )
    );
    track.append(el("div", { class: "tl-row" }));
  }

  const plan = el(
    "div",
    { class: "plan" },
    side,
    sideGrip(),
    el("div", { class: "tl-scroll" }, track)
  );

  return el(
    "div",
    {},
    el(
      "div",
      { class: "toolbar" },
      el("button", { class: "primary", onclick: () => openEditor(null) }, "New initiative"),
      searchBox(),
      el(
        "label",
        { style: "display:flex;gap:5px;align-items:center;margin:0" },
        el("input", {
          type: "checkbox",
          ...(showArchived ? { checked: true } : {}),
          onchange: (e) => {
            showArchived = e.target.checked;
            render();
          },
        }),
        "Show archived"
      ),
      el(
        "span",
        {
          class: "row",
          style: "gap:5px;align-items:center;border-left:1px solid var(--line);padding-left:12px",
        },
        el("span", { class: "muted" }, "Team"),
        el(
          "select",
          {
            title: "Show only rows that draw on one team",
            onchange: (e) => {
              teamFilter = e.target.value ? Number(e.target.value) : null;
              render();
            },
          },
          el("option", teamFilter === null ? { value: "", selected: true } : { value: "" }, "All teams"),
          state.teams.map((t) =>
            el("option", teamFilter === t.id ? { value: t.id, selected: true } : { value: t.id }, t.name)
          )
        )
      ),
      el("span", { class: "spacer" }),
      el(
        "span",
        { class: "muted" },
        teamFilter === null && state.teams.length > 1
          ? "Supply rows are summed across teams — filter to a team to see what constrains it."
          : "Drag a row to re-rank. Drag a bar to move the start."
      )
    ),
    plan,
    el(
      "div",
      { class: "legend" },
      el("span", {}, "● Green: fully staffed"),
      el("span", {}, "▲ Red: cannot be staffed, consumes nothing"),
      el("span", {}, "Grey: in the past or archived"),
      el("span", {}, edgeKey("glow-start"), "Blue start edge: could start earlier"),
      el("span", {}, edgeKey("glow-capacity"), "Yellow end edge: a month later would be short"),
      el("span", {}, edgeKey("glow-deadline"), "Red end edge: on its deadline, cannot move later"),
      el("span", {}, el("i", { class: "tick-key" }), "Red line: the deadline")
    )
  );
}

// A small green bar wearing one glow, for the legends.
const edgeKey = (glow) => el("i", { class: `edge-key ${glow}` });

// The glows say these in colour. This says them in words — in the bar's tooltip
// and in the panel a click on it opens — so colour is never the only signal.
function edgeNotes(initiative) {
  const notes = [];
  if (initiative.earliest_start) {
    notes.push(`Could start as early as ${monthLong(initiative.earliest_start)}`);
  }
  if (initiative.end_limit === "deadline") {
    notes.push(`Ends on its deadline, ${monthLong(initiative.deadline_month)} — cannot move later`);
  } else if (initiative.end_limit === "capacity") {
    notes.push("Cannot slip: a month later would be short");
  }
  return notes;
}

function sideRow(initiative) {
  const row = el(
    "div",
    {
      class: `side-row ${initiative.archived ? "archived" : ""}`,
      draggable: "true",
      ondragstart: (e) => {
        e.dataTransfer.setData("text/plain", String(initiative.id));
        e.dataTransfer.effectAllowed = "move";
      },
      ondragover: (e) => {
        e.preventDefault();
        const box = row.getBoundingClientRect();
        const below = e.clientY > box.top + box.height / 2;
        row.classList.toggle("drop-above", !below);
        row.classList.toggle("drop-below", below);
      },
      ondragleave: () => row.classList.remove("drop-above", "drop-below"),
      ondrop: (e) => {
        e.preventDefault();
        row.classList.remove("drop-above", "drop-below");
        const dragged = Number(e.dataTransfer.getData("text/plain"));
        if (!dragged || dragged === initiative.id) return;
        const box = row.getBoundingClientRect();
        const below = e.clientY > box.top + box.height / 2;
        const order = state.initiatives.map((i) => i.id).filter((id) => id !== dragged);
        const at = order.indexOf(initiative.id) + (below ? 1 : 0);
        order.splice(at, 0, dragged);
        send("POST", "/api/initiatives/reorder", { ordered_ids: order });
      },
    },
    el("span", { class: "rank" }, initiative.rank),
    el("span", { class: `dot ${initiative.status}` }),
    el(
      "span",
      { class: "name" },
      el(
        "button",
        { onclick: () => openEditor(initiative), title: `${initiative.name} — click to edit` },
        initiative.name
      )
    ),
    tagStrip(initiativeTeams(initiative))
  );
  return row;
}

// "Sep 2026 to Feb 2027", or just "Sep 2026" for a single month.
const monthSpan = (start, end) =>
  start === end ? monthLong(start) : `${monthLong(start)} to ${monthLong(end)}`;

// The first line answers what a bar is hovered for. A red bar's is which teams
// are short. Any other bar's is where it sits in time, because on a long list
// the month header is a long way up to trace. The glows follow in words, one
// to a line.
function barTitle(initiative, locked) {
  if (locked) return `${initiative.name} — archived`;
  const teams = initiative.status === "red" ? shortfallTeams(initiative) : [];
  const lead = teams.length
    ? `shortfalls in: ${teams.join(", ")}`
    : monthSpan(initiative.start_month, initiative.end_month);
  return [`${initiative.name} — ${lead}`, ...edgeNotes(initiative)].join("\n");
}

function timelineRow(initiative, months) {
  const row = el("div", { class: "tl-row" });
  const grid = el("div", { class: "grid" });
  for (const month of months) {
    grid.append(el("i", { class: Number(month.slice(5)) === 1 ? "q1" : "" }));
  }
  row.append(grid);

  const first = mIndex(months[0]);
  const offset = mIndex(initiative.start_month) - first;
  const span = initiative.length;
  const left = Math.max(0, offset) * COL;
  const cells = Math.min(span + Math.min(0, offset), months.length - Math.max(0, offset));

  // At the end of the deadline month, in this row only. Appended before the bar
  // so that where the two meet the bar is on top, and a drag that starts there
  // still takes hold of the bar.
  const deadline = initiative.deadline_month;
  const tick =
    deadline && months.includes(deadline) && !initiative.archived && initiative.status !== "past"
      ? el("div", {
          class: "deadline-tick",
          style: `left:${(months.indexOf(deadline) + 1) * COL}px`,
          title: `Deadline: ${monthLong(deadline)}`,
        })
      : null;
  if (tick) row.append(tick);

  // No month of the bar is on screen. Work that has finished lands here, but
  // so does work before or after a narrowed month window, and a live
  // initiative drawn as grey "ended" would hide its colour — red included —
  // behind something untrue. So the chip keeps the status, sits on the side
  // the bar is off to, and says which side that is.
  if (cells <= 0) {
    const later = offset >= months.length;
    const wide = Math.min(2, months.length) * COL;
    const ended = initiative.status === "past";
    row.append(
      el(
        "div",
        {
          class: `bar ${initiative.status}`,
          style: `left:${later ? months.length * COL - wide : 0}px;width:${wide - 4}px`,
          // barTitle, so a red chip still names what is holding it and the
          // glow sentences survive; only the side it is off to is added.
          title: ended
            ? "Ended before the current month"
            : `${barTitle(initiative, initiative.archived)}\n`
              + `${later ? "After" : "Before"} the months shown`,
        },
        initiative.status === "red" ? el("span", { class: "icon" }, "▲") : null,
        ended ? "ended" : later ? "later" : "earlier"
      )
    );
    // Nothing drags from a chip, so the tick can go back on top of it rather
    // than vanish under one sitting in the first or last two columns.
    if (tick) row.append(tick);
    return row;
  }

  const locked = initiative.archived;
  // An edge outside the month window is not on screen, so a glow there would be
  // lighting up the edge of the window instead, and saying something untrue
  // about where the bar starts or ends.
  const startShown = offset >= 0;
  const endShown = offset + span <= months.length;
  const glows = [
    startShown && initiative.earliest_start ? "glow-start" : "",
    endShown && initiative.end_limit === "deadline" ? "glow-deadline" : "",
    endShown && initiative.end_limit === "capacity" ? "glow-capacity" : "",
  ].join(" ");
  const bar = el(
    "div",
    {
      class: `bar ${initiative.status} ${locked ? "locked" : ""} ${glows}`,
      style: `left:${left}px;width:${cells * COL - 4}px`,
      title: barTitle(initiative, locked),
    },
    initiative.status === "red" ? el("span", { class: "icon" }, "▲") : null,
    el("span", {}, initiative.name)
  );

  bar.addEventListener("pointerdown", (event) => startBarDrag(event, initiative, bar, grid, months, locked));
  row.append(bar);
  return row;
}

function startBarDrag(event, initiative, bar, grid, months, locked) {
  event.preventDefault();
  const startX = event.clientX;
  // A start behind the current month is drawn clipped at column zero, so the
  // drag is measured from where the bar actually sits.
  const origin = Math.max(0, mIndex(initiative.start_month) - mIndex(months[0]));
  // R11: the end may never pass the deadline, so the drag stops at the last
  // start that still ends in time, and a bar already on its deadline cannot go
  // later at all. The server refuses it anyway; this keeps the bar from
  // following the pointer to a drop that would only bounce.
  const latest = initiative.deadline_month
    ? mIndex(initiative.deadline_month) - (initiative.length - 1) - mIndex(months[0])
    : Infinity;
  let target = origin;
  let moved = false;
  // A plain click lets go before the hints arrive. Painting them after that
  // would leave shading on the row, with nothing being dragged, until the next
  // render.
  let released = false;

  if (!locked) {
    api("GET", `/api/initiatives/${initiative.id}/fit`)
      .then(({ hints }) => {
        if (released) return;
        const set = new Set(hints);
        [...grid.children].forEach((cell, index) => {
          cell.classList.toggle("hint", set.has(months[index]));
        });
      })
      .catch(() => {});
  }

  const onMove = (e) => {
    if (locked) return;
    const delta = Math.round((e.clientX - startX) / COL);
    if (delta === 0 && !moved) return;
    moved = true;
    bar.classList.add("dragging");
    target = Math.max(0, Math.min(origin + delta, months.length - 1, latest));
    bar.style.left = `${target * COL}px`;
  };

  const onUp = () => {
    released = true;
    bar.releasePointerCapture(event.pointerId);
    bar.removeEventListener("pointermove", onMove);
    bar.removeEventListener("pointerup", onUp);
    bar.classList.remove("dragging");

    // target > latest only when even the first month on screen is too late: a
    // bar clipped at column zero whose deadline leaves it nowhere to go.
    if (!moved || months[target] === initiative.start_month || target > latest) {
      bar.style.left = `${origin * COL}px`;
      [...grid.children].forEach((cell) => cell.classList.remove("hint"));
      openShortfalls(initiative);
      return;
    }
    send("PATCH", `/api/initiatives/${initiative.id}`, { start_month: months[target] });
  };

  bar.setPointerCapture(event.pointerId);
  bar.addEventListener("pointermove", onMove);
  bar.addEventListener("pointerup", onUp);
}

// A shortfall on its own says a plan does not fit; it does not say what it is
// competing with. The engine hands back the cell's consumers as they stood when
// this initiative was evaluated — the reserves, plus the higher-ranked work that
// got in first — which is exactly what is in the way.
function takenBy(shortfall) {
  const held = shortfall.taken_by || [];
  if (!held.length) {
    // Nothing is competing: the team is simply too small for the ask. Saying
    // "taken by nothing" would be worse than saying why it is still short.
    return shortfall.reason === "no_supply_data"
      ? null
      : `Nothing else is using ${teamName(shortfall.team_id)} — it supplies `
        + `${fte(shortfall.supply)} and this needs ${fte(shortfall.wanted)}.`;
  }
  const names = held.map(
    (c) => `${c.name}${c.kind === "reserve" ? " (reserve)" : ""} ${fte(c.fte_h)}`
  );
  const unnamed = shortfall.taken_by_count - held.length;
  if (unnamed > 0) names.push(`${unnamed} more`);
  // With no supply row there is no total to measure the holders against, and
  // "out of 0.00 supplied" reads as a team with nothing rather than as a team
  // whose figures were never entered.
  return shortfall.reason === "no_supply_data"
    ? `Taken by ${names.join(", ")}.`
    : `Taken by ${names.join(", ")} — out of ${fte(shortfall.supply)} supplied.`;
}

function openShortfalls(initiative) {
  const rows = initiative.shortfalls.map((s) => {
    const cause = takenBy(s);
    return el(
      "li",
      {},
      `${teamName(s.team_id)} ${monthLong(s.month)}: short ${fte(s.short)} `,
      el("span", { class: "muted" }, s.reason === "no_supply_data" ? "(no supply data)" : ""),
      cause ? el("div", { class: "cause muted" }, cause) : null
    );
  });
  // The server spells out the first of them and counts the rest.
  const unlisted = initiative.shortfall_count - initiative.shortfalls.length;
  if (unlisted > 0) {
    rows.push(el("li", { class: "muted" },
      `and ${unlisted} more, in ${shortfallTeams(initiative).join(", ")}`));
  }
  drawer(
    el("h2", {}, initiative.name),
    el(
      "dl",
      {},
      el("dt", {}, "Status"),
      el("dd", { class: `status-${initiative.status}` }, initiative.status),
      el("dt", {}, "Rank"),
      el("dd", {}, initiative.rank),
      el("dt", {}, "Start"),
      el("dd", {}, monthLong(initiative.start_month)),
      el("dt", {}, "End"),
      el("dd", {}, monthLong(initiative.end_month)),
      el("dt", {}, "Deadline"),
      initiative.deadline_month
        ? el("dd", {}, monthLong(initiative.deadline_month))
        : el("dd", { class: "muted" }, "None"),
      ...(initiative.reference
        ? [el("dt", {}, "Reference"), el("dd", {}, initiative.reference)]
        : [])
    ),
    edgeNotes(initiative).map((note) => el("p", {}, `${note}.`)),
    rows.length ? el("h3", {}, "Shortfalls") : null,
    rows.length ? el("ul", {}, rows) : el("p", { class: "muted" }, "No shortfalls."),
    el("button", { onclick: () => openEditor(initiative) }, "Edit initiative")
  );
}

// --- initiative editor -------------------------------------------------------

function openEditor(initiative) {
  const isNew = !initiative;
  const months = state.months;
  const data = initiative || {
    name: "",
    owner: "",
    notes: "",
    start_month: months[0],
    end_month: months[0],
    deadline_month: null,
    demand: [],
    length: 1,
    archived: false,
  };

  // The dates as the server keeps them: a start, a length and an optional
  // deadline. The length is the column count, one per month from start to end,
  // so moving the start carries the end with it just as it carries the demand.
  // `wanted` is the length asked for, which only the End list changes, and
  // `columns` is what the deadline leaves of it. Kept apart so that a start or
  // a deadline moved and then moved back puts the end back where it was,
  // rather than saving an initiative shorter than anyone chose.
  let start = data.start_month;
  let wanted = data.length;
  let columns = data.length;
  let deadline = data.deadline_month || null;
  let clamped = 0; // months the deadline is cutting off the length asked for
  const end = () => monthAdd(start, columns - 1);
  const grid = new Map(data.demand.map((d) => [`${d.team_id}|${d.offset}`, d.fte_h]));

  const nameInput = el("input", { value: data.name, placeholder: "Initiative name" });
  const ownerInput = el("input", { value: data.owner || "" });
  const notesInput = el("input", { value: data.notes || "" });
  const startSelect = el("select", {});
  const endSelect = el("select", {});
  const deadlineSelect = el("select", {
    title: "A hard limit (R11): nothing about this initiative may end after it",
  });

  // Each list depends on the other two, so all three are rebuilt on any change
  // of date, and none of them offers a month the server would refuse.
  function drawMonthSelects() {
    const byDeadline = (m) => !deadline || mIndex(m) <= mIndex(deadline);
    // A start behind the current month is outside the display range. Keep it as
    // an option so saving the other fields does not silently move it forward.
    const starts = months.includes(data.start_month) ? months : [data.start_month, ...months];
    setChildren(startSelect, monthOptions(starts.filter(byDeadline), start));

    const ahead = Array.from({ length: MAX_MONTHS }, (_, n) => monthAdd(start, n));
    setChildren(endSelect, monthOptions(ahead.filter(byDeadline), end()));

    // A deadline further out than the list reaches can only have come from an
    // import. Kept for the same reason as the start above.
    const deadlines = deadline && !ahead.includes(deadline) ? [...ahead, deadline] : ahead;
    setChildren(
      deadlineSelect,
      el("option", deadline ? { value: "" } : { value: "", selected: true }, "No deadline"),
      monthOptions(deadlines, deadline)
    );
  }

  // Moving the start keeps the length, as a drag does, and moving the deadline
  // in keeps the end where it was, but neither may carry the end past the
  // deadline (R11). Where one would, the end stops at the deadline and the grid
  // loses columns, which the note under it owns up to. Worked out afresh from
  // the length asked for each time, so the note counts the whole cut however
  // many steps it took, and the columns come back once the deadline allows.
  // At least one column is always left: no start on offer is after the deadline.
  function clampToDeadline() {
    columns = deadline ? Math.min(wanted, mIndex(deadline) - mIndex(start) + 1) : wanted;
    clamped = wanted - columns;
  }

  const gridBox = el("div", { class: "scroll-x" });
  const note = el("p", { class: "muted", style: "margin:6px 0 0", hidden: true });

  // Demand is stored as an offset from the start month, so that moving the
  // start moves the whole profile. The grid shows the months those offsets
  // currently land on, because "+3" means nothing to a reader.
  const columnMonth = (offset) => monthAdd(start, offset);

  function drawGrid() {
    const head = el(
      "tr",
      {},
      el("th", { class: "team" }, "Team"),
      Array.from({ length: columns }, (_, offset) =>
        el(
          "th",
          { title: `${monthLong(columnMonth(offset))} — month ${offset + 1} of the initiative` },
          monthLabel(columnMonth(offset))
        )
      )
    );
    const body = state.teams.map((team) =>
      el(
        "tr",
        {},
        el("td", { class: "team" }, team.name),
        Array.from({ length: columns }, (_, offset) => {
          const key = `${team.id}|${offset}`;
          return el(
            "td",
            { class: "grid-in" },
            el("input", {
              type: "number",
              step: "0.05",
              min: "0",
              value: grid.has(key) ? fte(grid.get(key)) : "",
              onchange: (e) => {
                const value = parseFte(e.target.value);
                if (value == null || value === 0) grid.delete(key);
                else grid.set(key, value);
              },
            })
          );
        })
      )
    );
    setChildren(gridBox, el("table", {}, el("thead", {}, head), el("tbody", {}, body)));
  }

  // Demand in columns that have been cut off is still held, so that moving the
  // end out again brings it back, but Save will not send it. Saying so is the
  // difference between a shorter grid and demand that vanishes on Save.
  //
  // The End list stops at the deadline, so with the end on the deadline "move
  // the end month out" is advice the form will not let anyone take. A cut the
  // deadline made undoes itself once the deadline moves, since the length
  // asked for is remembered; an end shortened by hand needs moving as well.
  function drawNote() {
    const beyond = [...grid.keys()].some((key) => Number(key.split("|")[1]) >= columns);
    const plural = clamped === 1 ? "" : "s";
    const onDeadline = deadline && mIndex(end()) >= mIndex(deadline);
    const advice = clamped
      ? "move the deadline out to keep it"
      : onDeadline
        ? "move the deadline out, then the end month, to keep it"
        : "move the end month out again to keep it";
    setChildren(
      note,
      clamped
        ? `The deadline cut ${clamped} month${plural} off the end, which is now ${monthLong(end())}. `
        : null,
      beyond
        ? `Demand entered after ${monthLong(end())} will not be saved \u2014 ${advice}.`
        : null
    );
    note.hidden = !clamped && !beyond;
  }

  const fillTeam = el("select", {}, state.teams.map((t) => el("option", { value: t.id }, t.name)));
  const fillFrom = el("select", {});
  const fillTo = el("select", {});
  const fillValue = el("input", { type: "number", step: "0.05", min: "0", value: "0.50", style: "width:62px" });

  // Rebuilt whenever the start or the end changes, so the dropdowns always name
  // the months actually on screen. A "to" on the last column stays on the last
  // column, so that it goes on meaning "through to the end".
  function drawFillRange() {
    const from = Number(fillFrom.value || 0);
    const toEnd = fillTo.value === "" || Number(fillTo.value) === fillTo.options.length - 1;
    const to = toEnd ? columns - 1 : Number(fillTo.value);
    const options = (offset) =>
      Array.from({ length: columns }, (_, o) =>
        el("option", o === offset ? { value: o, selected: true } : { value: o }, monthLong(columnMonth(o)))
      );
    setChildren(fillFrom, ...options(Math.min(from, columns - 1)));
    setChildren(fillTo, ...options(Math.min(to, columns - 1)));
  }

  function redraw() {
    drawMonthSelects();
    drawGrid();
    drawFillRange();
    drawNote();
  }
  redraw();

  startSelect.addEventListener("change", () => {
    start = startSelect.value;
    clampToDeadline();
    redraw();
  });
  endSelect.addEventListener("change", () => {
    // A new length asked for, and one the list has already held to the deadline.
    wanted = columns = mIndex(endSelect.value) - mIndex(start) + 1;
    clamped = 0;
    redraw();
  });
  deadlineSelect.addEventListener("change", () => {
    deadline = deadlineSelect.value || null;
    clampToDeadline();
    redraw();
  });

  let createdId = null;
  async function save() {
    // Values in columns an earlier end cut off are still in `grid`, so only the
    // columns on screen are sent. The server refuses demand past the end anyway;
    // this keeps a shortened grid from turning into a failed Save.
    const lines = [...grid.entries()]
      .map(([key, value]) => {
        const [teamId, offset] = key.split("|").map(Number);
        return { team_id: teamId, offset, fte_h: value };
      })
      .filter((line) => line.offset < columns);
    const dates = { start_month: start, end_month: end(), deadline_month: deadline };
    try {
      // A new initiative is created once. If the create lands and the demand
      // after it fails, the retry patches the row it already made rather than
      // making a second one — and the id is the one the server says it made,
      // not the highest in the plan, which a second tab may have just added.
      let id = initiative ? initiative.id : createdId;
      if (id === null) {
        const created = await api("POST", "/api/initiatives", {
          name: nameInput.value.trim() || "Untitled",
          ...dates,
          owner: ownerInput.value,
          notes: notesInput.value,
        });
        setState(created);
        id = createdId = created.created_id;
      } else {
        const patch = {
          name: nameInput.value.trim() || data.name,
          owner: ownerInput.value,
          notes: notesInput.value,
          ...dates,
        };
        setState(await api("PATCH", `/api/initiatives/${id}`, patch));
      }
      // amend=1: this is the second half of one Save, so it folds into the
      // checkpoint the create or patch above already took. Without it, undoing
      // one click would take two presses.
      setState(await api("PUT", `/api/initiatives/${id}/demand?amend=1`, { lines }));
      render();
      closeDrawer();
    } catch (err) {
      toast(err.message);
    }
  }

  drawer(
    el("h2", {}, isNew ? "New initiative" : `Edit ${data.name}`),
    field("Name", nameInput),
    field("Owner", ownerInput),
    field("Start month", startSelect),
    field("End month", endSelect),
    field("Deadline", deadlineSelect),
    data.reference
      ? field(
          "Reference (set by import)",
          el("input", { value: data.reference, disabled: true, title: "Imported rows match on this" })
        )
      : null,
    field("Notes", notesInput),
    el("h3", {}, "Demand, FTE per team per month"),
    el(
      "p",
      { class: "muted", style: "margin:0 0 6px" },
      "One column per month from the start month to the end month. Move the start "
        + "and the whole profile moves with it, end included."
    ),
    gridBox,
    note,
    el(
      "div",
      { style: "margin-top:8px" },
      el(
        "div",
        { class: "row" },
        el("span", { class: "muted" }, "Set"),
        fillTeam,
        el("span", { class: "muted" }, "to"),
        fillValue,
        el("span", { class: "muted" }, "FTE")
      ),
      el(
        "div",
        { class: "row", style: "margin-top:5px" },
        el("span", { class: "muted" }, "from"),
        fillFrom,
        el("span", { class: "muted" }, "to"),
        fillTo,
        el(
          "button",
          {
            onclick: () => {
              const value = parseFte(fillValue.value);
              const from = Number(fillFrom.value);
              const to = Number(fillTo.value);
              for (let offset = from; offset <= to && offset < columns; offset++) {
                const key = `${fillTeam.value}|${offset}`;
                if (!value) grid.delete(key);
                else grid.set(key, value);
              }
              drawGrid();
            },
          },
          "Apply"
        )
      )
    ),
    el(
      "div",
      { class: "row", style: "margin-top:16px" },
      el("button", { class: "primary", onclick: save }, isNew ? "Create initiative" : "Save changes"),
      !isNew
        ? el(
            "button",
            {
              onclick: () =>
                send("PATCH", `/api/initiatives/${initiative.id}`, { archived: !data.archived }).then(
                  closeDrawer
                ),
            },
            data.archived ? "Restore" : "Archive"
          )
        : null,
      !isNew
        ? el(
            "button",
            {
              class: "danger",
              onclick: () => {
                if (confirm(`Delete ${data.name}? This cannot be undone.`)) {
                  send("DELETE", `/api/initiatives/${initiative.id}`).then(closeDrawer);
                }
              },
            },
            "Delete"
          )
        : null
    ),
    !isNew ? el("p", { class: "muted", style: "margin-top:12px" }, `Status: ${data.status}`) : null
  );
}

function field(label, input) {
  return el("div", { class: "field" }, el("label", {}, label), input);
}

// --- capacity heatmap --------------------------------------------------------

// Utilisation 0..1 to a hue. Green (140) through amber to red (0): a straight
// green-to-red interpolation crosses olive and reads as muddy rather than
// "getting full". Anything at or over 100% pins to red.
function utilisationHue(fraction) {
  const clamped = Math.min(Math.max(fraction, 0), 1);
  return Math.round(140 - 140 * clamped);
}

function utilisationLegend() {
  const steps = [0, 25, 50, 75, 100];
  return el(
    "span",
    { class: "legend-scale" },
    el("span", { class: "muted" }, "Utilisation"),
    ...steps.map((pct) =>
      el("span", { class: "swatch", style: `--u:${utilisationHue(pct / 100)}` }, `${pct}%`)
    )
  );
}

function renderHeatmap() {
  const months = visibleMonths();
  const head = el(
    "tr",
    {},
    el("th", { class: "team" }, "Team"),
    months.map((m) => el("th", {}, monthLabel(m)))
  );

  const rows = state.teams.map((team) =>
    el(
      "tr",
      {},
      el("td", { class: "team" }, team.name),
      months.map((month) => {
        const cell = cellAt(team.id, month);
        if (!cell) return el("td", {}, "");
        const used = cell.reserved + cell.allocated;
        // Supply of zero with something drawing on it is over-subscribed, not
        // a division by zero. Reserves can do that (R10).
        const over = cell.supply === 0 && used > 0;
        const pct = cell.supply ? Math.round((used / cell.supply) * 100) : 0;

        const classes = ["cell"];
        if (cell.warnings.length) classes.push("warn");
        if (!cell.has_supply_row) classes.push("nodata");

        return el(
          "td",
          {
            class: classes.join(" "),
            // Hue carries the load: 140 is green at idle, 0 is red at full.
            // The numbers stay in the cell, so colour is a second reading of
            // the same fact rather than the only one.
            style: cell.has_supply_row ? `--u:${utilisationHue(over ? 1 : pct / 100)}` : "",
            title: `${team.name}, ${monthLong(month)} — ${
              !cell.has_supply_row
                ? "no supply data"
                : over
                ? "over-subscribed with no supply"
                : `${pct}% utilised, ${fte(cell.free)} free`
            }`,
            onclick: () => openCell(team, month),
          },
          el("span", {}, !cell.has_supply_row ? "—" : over ? ">100%" : `${pct}%`),
          el("span", { class: "free" }, `${fte(cell.free)} free`)
        );
      })
    )
  );

  return el(
    "div",
    {},
    el(
      "div",
      { class: "toolbar" },
      el("span", { class: "muted" }, "Utilisation of supply, and free FTE after reserves and green initiatives. Click a cell for the breakdown."),
      el("span", { class: "spacer" }),
      utilisationLegend()
    ),
    el("div", { class: "scroll-x" }, el("table", {}, el("thead", {}, head), el("tbody", {}, rows)))
  );
}

function openCell(team, month) {
  const cell = cellAt(team.id, month);
  const consumers = cell.consumers.map((c) =>
    el("li", {}, `${c.name} — ${fte(c.fte_h)} `, el("span", { class: "muted" }, c.kind))
  );
  drawer(
    el("h2", {}, `${team.name}, ${monthLong(month)}`),
    el(
      "dl",
      {},
      el("dt", {}, "Supply"),
      el("dd", {}, cell.has_supply_row ? fte(cell.supply) : "No supply data"),
      el("dt", {}, "Reserved"),
      el("dd", {}, fte(cell.reserved)),
      el("dt", {}, "Allocated"),
      el("dd", {}, fte(cell.allocated)),
      el("dt", {}, "Free"),
      el("dd", {}, fte(cell.free))
    ),
    cell.warnings.includes("reserve_exceeds_supply")
      ? el("p", { class: "status-red" }, "Reserves exceed supply here. Available capacity is clamped to zero.")
      : null,
    consumers.length ? el("h3", {}, "Consuming this cell") : null,
    consumers.length ? el("ul", {}, consumers) : el("p", { class: "muted" }, "Nothing allocated."),
    el(
      "p",
      { class: "muted" },
      "Red initiatives are not listed: they consume nothing until they fit."
    )
  );
}

// --- supply and reserves -----------------------------------------------------

function renderSupply() {
  return el(
    "div",
    {},
    el("h2", {}, "Teams"),
    el(
      "div",
      { class: "row", style: "margin-bottom:14px" },
      state.teams.map((team) =>
        el(
          "span",
          { class: "row", style: "gap:2px" },
          el("input", {
            value: team.name,
            style: "width:110px",
            onchange: (e) => send("PATCH", `/api/teams/${team.id}`, { name: e.target.value }),
          }),
          el(
            "button",
            {
              class: "danger",
              title: "Delete team",
              onclick: () =>
                confirm(`Delete ${team.name}, its supply, reserves and demand?`) &&
                send("DELETE", `/api/teams/${team.id}`),
            },
            "×"
          )
        )
      ),
      el(
        "button",
        {
          onclick: () => {
            const name = prompt("Team name");
            if (name) send("POST", "/api/teams", { name });
          },
        },
        "Add team"
      )
    ),

    el("h2", {}, "Supply"),
    fillForm(
      "Set supply",
      "Leave the FTE box empty to clear those months. A cleared month has no " +
        "supply data, which is not the same as a supply of zero: shortfalls " +
        "there are labelled separately.",
      (payload) => send("PUT", "/api/supply", payload)
    ),
    monthGrid(
      (team, month) => (state.supply[String(team.id)] || {})[month],
      (team, month, value) =>
        send("PUT", "/api/supply", {
          team_id: team.id,
          from_month: month,
          to_month: month,
          fte_h: value,
        })
    ),

    ...state.reserves.map((reserve) =>
      el(
        "div",
        {},
        el(
          "h2",
          { style: "margin-top:20px" },
          `Reserve: ${reserve.name} `,
          el(
            "button",
            {
              class: "danger",
              style: "margin-left:6px",
              onclick: () =>
                confirm(`Delete the ${reserve.name} reserve?`) &&
                send("DELETE", `/api/reserves/${reserve.id}`),
            },
            "Delete"
          )
        ),
        fillForm(
          "Set reserve",
          "Leave the FTE box empty, or set it to zero, to remove this reserve " +
            "from those months.",
          (payload) => send("PUT", `/api/reserves/${reserve.id}/lines`, payload)
        ),
        monthGrid(
          (team, month) => (reserve.lines[String(team.id)] || {})[month],
          (team, month, value) =>
            send("PUT", `/api/reserves/${reserve.id}/lines`, {
              team_id: team.id,
              from_month: month,
              to_month: month,
              fte_h: value,
            })
        )
      )
    ),

    el(
      "div",
      { style: "margin-top:16px" },
      el(
        "button",
        {
          onclick: () => {
            const name = prompt("Reserve name");
            if (name) send("POST", "/api/reserves", { name });
          },
        },
        "Add reserve"
      )
    )
  );
}

function fillForm(label, hint, submit) {
  const team = el("select", {}, state.teams.map((t) => el("option", { value: t.id }, t.name)));
  const window = visibleMonths();
  const from = el("input", { value: window[0], style: "width:88px" });
  const to = el("input", { value: window[window.length - 1], style: "width:88px" });
  const value = el("input", { type: "number", step: "0.05", min: "0" });
  return el(
    "div",
    { style: "margin-bottom:12px" },
    el(
      "div",
      { class: "row" },
      el("span", { class: "muted" }, "Set"),
      team,
      el("span", { class: "muted" }, "to"),
      value,
      el("span", { class: "muted" }, "FTE from"),
      from,
      el("span", { class: "muted" }, "to"),
      to,
      el(
        "button",
        {
          onclick: () =>
            submit({
              team_id: Number(team.value),
              from_month: from.value.trim(),
              to_month: to.value.trim(),
              fte_h: value.value.trim() === "" ? null : parseFte(value.value),
            }),
        },
        label
      )
    ),
    el("p", { class: "muted", style: "margin:5px 0 0" }, hint)
  );
}

function monthGrid(read, write) {
  const months = visibleMonths();
  const head = el(
    "tr",
    {},
    el("th", { class: "team" }, "Team"),
    months.map((m) => el("th", {}, monthLabel(m)))
  );
  const rows = state.teams.map((team) =>
    el(
      "tr",
      {},
      el("td", { class: "team" }, team.name),
      months.map((month) => {
        const current = read(team, month);
        return el(
          "td",
          { class: "grid-in" },
          el("input", {
            type: "number",
            step: "0.05",
            min: "0",
            value: current == null ? "" : fte(current),
            title: `${team.name}, ${monthLong(month)}`,
            onchange: (e) =>
              write(team, month, e.target.value.trim() === "" ? null : parseFte(e.target.value)),
          })
        );
      })
    )
  );
  return el("div", { class: "scroll-x" }, el("table", {}, el("thead", {}, head), el("tbody", {}, rows)));
}

// --- settings ----------------------------------------------------------------

// Plain HTTP on a LAN is not a secure context, so navigator.clipboard does not
// exist there. Selecting the text and asking the browser to copy still works.
function copyFrom(box, report) {
  const done = (message) => report(message);
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(box.value).then(
      () => done("Copied."),
      () => done("Select the text and copy it with Ctrl+C.")
    );
    return;
  }
  try {
    box.select();
    box.setSelectionRange(0, box.value.length);
    done(document.execCommand("copy") ? "Copied." : "Select the text and copy it with Ctrl+C.");
  } catch (err) {
    done("Select the text and copy it with Ctrl+C.");
  }
}

function converterPanel() {
  const input = el("textarea", {
    rows: "5",
    spellcheck: "false",
    placeholder: state.teams.map((t) => `${t.name}: 1`).join("\n"),
    style: "width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px",
  });
  const output = el("textarea", {
    rows: "2",
    readonly: "readonly",
    spellcheck: "false",
    style: "width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px",
  });
  const result = el("div", { class: "import-result" });
  const outputBox = el("div", { hidden: "hidden" }, output);

  async function convert() {
    const text = input.value;
    setChildren(result);
    try {
      const response = await fetch("/api/convert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const data = await response.json();
      if (!response.ok) {
        outputBox.hidden = true;
        const detail = (data && data.detail) || {};
        setChildren(result, 
          el("p", { class: "status-red" }, detail.message || "Could not convert."),
          el("ul", { class: "import-errors" }, (detail.errors || []).map((e) => el("li", {}, e)))
        );
        return;
      }
      output.value = data.csv;
      outputBox.hidden = false;
      setChildren(result, 
        el("p", { class: "status-green" }, `${data.names.length} teams converted.`),
        data.unknown.length
          ? el("p", { class: "muted" },
              `Not a team here yet: ${data.unknown.join(", ")}. The import will reject `
                + "these unless you add them first.")
          : null
      );
    } catch (err) {
      setChildren(result, el("p", { class: "status-red" }, err.message));
    }
  }

  return el(
    "div",
    {},
    el("p", { class: "muted" },
      "Turn a demand summary into the two CSV rows an import needs \u2014 the team "
      + "names, and their FTE. Spacing and quote marks do not matter, and the numbers "
      + "are checked against the same rules the import applies."),
    el("pre", { class: "sample" }, state.teams.map((t, i) => `${t.name}: ${i ? "0.5" : "1"}`).join("\n")),
    input,
    el("div", { class: "row", style: "margin-top:8px" },
      el("button", { class: "primary", onclick: convert }, "Convert"),
      el("button", {
        onclick: () => {
          input.value = "";
          output.value = "";
          outputBox.hidden = true;
          setChildren(result);
        },
      }, "Clear")),
    outputBox,
    el("div", { class: "row", style: "margin-top:6px" },
      el("button", {
        onclick: () =>
          copyFrom(output, (message) =>
            setChildren(result, el("p", { class: "muted" }, message))),
      }, "Copy"),
      el("button", {
        title: "Put these columns straight into the import box below",
        onclick: () => {
          const box = document.querySelector("#view .import-csv");
          if (!box || !output.value) return;
          const [header, values] = output.value.split("\n");
          box.value = `InitiativeName,Reference,StartMonth,EndMonth,${header}\n`
            + `,,,${values ? "," + values : ""}`;
          box.focus();
          setChildren(result, 
            el("p", { class: "muted" }, "Dropped into the import box \u2014 fill in the first four columns.")
          );
        },
      }, "Use in the import below")),
    result
  );
}

function importPanel() {
  const teams = state.teams.map((t) => t.name);
  const sample =
    ["InitiativeName", "Reference", "StartMonth", "EndMonth", ...teams].join(",") +
    "\n" +
    ["Project123", "PRO-001", state.months[0], state.months[Math.min(3, state.months.length - 1)],
      ...teams.map((_, i) => (i === 0 ? "1" : "0.5"))].join(",");

  const box = el("textarea", {
    class: "import-csv",
    rows: "6",
    spellcheck: "false",
    placeholder: "Paste CSV here, or choose a file above",
    style: "width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px",
  });
  const result = el("div", { class: "import-result" });
  const file = el("input", {
    type: "file",
    accept: ".csv,text/csv,text/plain",
    onchange: (e) => {
      const chosen = e.target.files && e.target.files[0];
      if (!chosen) return;
      const reader = new FileReader();
      reader.onload = () => {
        box.value = String(reader.result || "");
        setChildren(result, el("p", { class: "muted" }, `Loaded ${chosen.name}. Check it, then import.`));
      };
      reader.readAsText(chosen);
    },
  });

  async function run() {
    const csv = box.value.trim();
    if (!csv) {
      setChildren(result, el("p", { class: "status-red" }, "Nothing to import — paste some CSV or choose a file."));
      return;
    }
    setChildren(result, el("p", { class: "muted" }, "Importing…"));
    try {
      const response = await fetch("/api/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csv }),
      });
      const data = await response.json();
      if (!response.ok) {
        // Every problem at once, and nothing was written. Keep the pasted text
        // so it can be corrected rather than re-pasted.
        const detail = data && data.detail;
        const problems = (detail && detail.errors) || [String((detail && detail.message) || "Import failed.")];
        // The last import's green summary sits just above this. Left there, it
        // reads as though this one half-worked, when nothing was written.
        importResult = null;
        summary.forEach((node) => node && node.remove());
        setChildren(result, 
          el("p", { class: "status-red" }, (detail && detail.message) || "Import failed."),
          el("ul", { class: "import-errors" }, problems.map((p) => el("li", {}, p)))
        );
        return;
      }
      setState(data);
      importResult = data.import;
      render();
    } catch (err) {
      setChildren(result, el("p", { class: "status-red" }, err.message));
    }
  }

  const summary = [];
  if (importResult) {
    const { created, updated, changed } = importResult;
    summary.push(
      el("p", { class: "status-green" },
        `Imported: ${created.length} created, ${updated.length} updated.`),
      created.length ? el("p", { class: "muted" }, `Created: ${created.join(", ")}`) : null,
      updated.length ? el("p", { class: "muted" }, `Updated: ${updated.join(", ")}`) : null,
      changed.length
        ? el("div", {},
            el("p", { class: "muted", style: "margin-bottom:4px" }, "Status changed as a result:"),
            el("ul", { class: "import-errors" }, changed.map((c) =>
              el("li", {},
                `${c.name}: `,
                el("span", { class: `status-${c.from}` }, c.from),
                " → ",
                el("span", { class: `status-${c.to}` }, c.to)))))
        : el("p", { class: "muted" }, "Nothing already in the plan changed colour.")
    );
  }

  return el(
    "div",
    {},
    el("p", { class: "muted" },
      "Create or update initiatives from a spreadsheet or issue-tracker export. " +
      "Rows are matched on Reference, so importing the same file again updates " +
      "those initiatives rather than duplicating them."),
    el("pre", { class: "sample" }, sample),
    el("ul", { class: "import-notes muted" },
      el("li", {}, "One column per team, headed with the team name. The value is that team's FTE for every month from StartMonth to EndMonth inclusive."),
      el("li", {}, "A blank team cell means that team is not needed. Column order and capitalisation do not matter."),
      el("li", {}, "StartMonth and EndMonth are YYYY-MM, but a full date is accepted too \u2014 1/07/2026 0:00 is read as 2026-07. Slashed dates are read day-first."),
      el("li", {}, "An optional Deadline column, in the same format, sets each row\u2019s deadline \u2014 so no team can be called Deadline. A blank cell means no deadline, and clears one already set. Leave the column out and the deadlines already in the plan are kept. Either way, an EndMonth after the deadline is refused (R11)."),
      el("li", {}, "A Jira CSV export imports as it is. Summary, Issue key, Target start and Target end stand in for the first four columns, and each team\u2019s FTE is read from the \u201cTeam: FTE\u201d lines of its Team Capacity field. Every other column, and every other line of that field, is ignored. A team this plan does not have is refused only if it is given FTE \u2014 at 0 it is skipped."),
      el("li", {}, "A start in the past is accepted — only the remaining months are evaluated."),
      el("li", {}, "New rows are added below everything already in the plan. Nothing is ever deleted or re-ranked."),
      el("li", {}, "If anything is wrong, the whole file is rejected and you get every problem at once.")),
    el("div", { class: "row", style: "margin:8px 0" }, file),
    box,
    el("div", { class: "row", style: "margin-top:8px" },
      el("button", { class: "primary", onclick: run }, "Import"),
      el("button", { onclick: () => { box.value = ""; importResult = null; setChildren(result); } }, "Clear")),
    ...summary.filter(Boolean),
    result
  );
}

// The server renders the export, and this panel shows what it rendered rather
// than rebuilding it here. One definition of what an export is, not two that
// can drift apart over a detail like escaping a leading "=".
function exportPanel() {
  const preview = el("textarea", {
    rows: "6",
    readonly: "readonly",
    spellcheck: "false",
    style: "width:100%;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px",
  });
  const result = el("div", { class: "import-result" });

  if (exportCsv === null) {
    preview.value = "Loading\u2026";
    if (!exportPending) {
      exportPending = true;
      fetch("/api/export.csv")
        .then((response) => response.text())
        .then((text) => {
          exportCsv = text;
          exportPending = false;
          // Only repaint if this is still the tab being looked at.
          if (view === "convert") render();
        })
        .catch(() => {
          exportPending = false;
          preview.value = "Could not build the export.";
        });
    }
  } else {
    preview.value = exportCsv;
  }

  const archived = state.initiatives.filter((i) => i.archived).length;
  const rows = exportCsv === null ? null : exportCsv.trim().split(/\r?\n/).length - 1;
  const missing = state.initiatives.filter((i) => !i.archived && !i.reference).length;

  return el(
    "div",
    {},
    el("p", { class: "muted" },
      "Every initiative in the plan as five columns \u2014 name, reference, start "
      + "month, end month and deadline \u2014 for pushing back into an issue tracker. "
      + "The end month is the one set on the initiative, and the deadline is blank "
      + "where there is none."),
    el("ul", { class: "import-notes muted" },
      el("li", {},
        el("b", {}, "No team columns, and no FTE. "),
        "An import gives a team one figure for the whole span, and a profile "
        + "dialled in month by month cannot be written that way. Rather than "
        + "flatten it and export a number you did not enter, the FTE is left out."),
      el("li", {},
        el("b", {}, "This is not a backup. "),
        "Teams, supply, reserves, rank, owner, notes and archived state are not in "
        + "these five columns. Feeding this file back into the import above is "
        + "refused \u2014 it has no team columns \u2014 which is the safe answer, because "
        + "an import replaces the demand of every row it matches."),
      el("li", {}, "Archived initiatives are left out: \u201cset aside\u201d is not one of "
        + "the five columns, so exporting them would present them as live work."),
      el("li", {}, "Rows come out in rank order.")),
    el("div", { class: "row", style: "margin:10px 0" },
      el("a",
        {
          class: "button primary",
          href: "/api/export.csv",
          download: "",
          onclick: () => setChildren(result, el("p", { class: "muted" }, "Downloaded.")),
        },
        "Download CSV"),
      el("button",
        {
          onclick: () =>
            copyFrom(preview, (message) =>
              setChildren(result, el("p", { class: "muted" }, message))),
        },
        "Copy")),
    preview,
    rows === null
      ? null
      : el("p", { class: "muted", style: "margin-top:6px" },
          `${rows} initiative${rows === 1 ? "" : "s"} in the file`
          + (archived ? `, ${archived} archived one${archived === 1 ? "" : "s"} left out` : "")
          + "."),
    missing
      ? el("p", { class: "muted" },
          `${missing} of them ${missing === 1 ? "has" : "have"} no Reference. A tracker `
          + "matching on that key will create new issues for those rather than update "
          + "existing ones.")
      : null,
    result
  );
}

function renderConvert() {
  return el(
    "div",
    { class: "prose" },
    el("h2", {}, "Convert a demand summary"),
    converterPanel(),
    el("h2", { style: "margin-top:26px" }, "Import from CSV"),
    importPanel(),
    el("h2", { style: "margin-top:26px" }, "Export to CSV"),
    exportPanel()
  );
}

function renderSettings() {
  const horizon = el("input", { type: "number", min: "1", max: "120", value: state.settings.horizon_months });
  const clock = el("input", {
    value: state.settings.current_month_override ? state.settings.current_month : "",
    placeholder: state.settings.today_month,
    style: "width:100px",
  });

  return el(
    "div",
    { style: "max-width:520px" },
    el("h2", {}, "Settings"),
    field("Horizon, months (display range only)", horizon),
    el(
      "div",
      { class: "field" },
      el("label", {}, "Current month override, as YYYY-MM (blank uses the real clock)"),
      el(
        "div",
        { class: "row" },
        clock,
        el("span", { class: "muted" }, `today is ${monthLong(state.settings.today_month)}`)
      )
    ),
    el(
      "div",
      { class: "row" },
      el(
        "button",
        {
          class: "primary",
          onclick: () =>
            send("PUT", "/api/settings", {
              horizon_months: Number(horizon.value),
              current_month: clock.value.trim(),
            }),
        },
        "Save settings"
      )
    ),
    el("h3", {}, "Clear the initiatives"),
    el(
      "p",
      { class: "muted" },
      "Deletes every initiative and its demand. Teams, supply and reserves stay " +
        "exactly as they are, ready for a fresh import. Undoable with Ctrl+Z."
    ),
    el(
      "div",
      { class: "row" },
      el(
        "button",
        {
          class: "danger",
          disabled: !state.initiatives.length,
          onclick: () =>
            confirm(
              (state.initiatives.length === 1
                ? "Delete the only initiative? "
                : `Delete all ${state.initiatives.length} initiatives? `) +
                "Teams, supply and reserves are kept."
            ) && send("DELETE", "/api/initiatives"),
        },
        "Delete all initiatives"
      )
    ),
    el("h3", {}, "Start again"),
    el(
      "p",
      { class: "muted" },
      "Both of these delete every team, reserve and initiative. Neither touches " +
        "the horizon or the clock override above \u2014 those are how you are looking " +
        "at a plan, not part of one. Both are undoable with Ctrl+Z while this " +
        "page stays open."
    ),
    el(
      "div",
      { class: "row" },
      el(
        "button",
        {
          class: "danger",
          title: "Teams SOC and GRC, initiatives A, B and C, with B short of GRC",
          onclick: () =>
            confirm("Delete all data and reload the fixture?") && send("POST", "/api/seed"),
        },
        "Reset to fixture"
      ),
      el(
        "button",
        {
          class: "danger",
          title: "An empty plan: no teams, no reserves, no initiatives",
          onclick: () =>
            confirm(
              "Delete every team, reserve and initiative, leaving an empty plan?"
            ) && send("POST", "/api/reset"),
        },
        "Reset to zero"
      )
    ),
    el(
      "p",
      { class: "muted", style: "margin-top:6px" },
      "\u201cReset to zero\u201d leaves the plan empty and keeps it that way. Adding the " +
        "first team is the start of setting one up from scratch."
    )
  );
}

// --- rules -------------------------------------------------------------------

const RULES = [
  ["R1", "Plan in whole months, and store FTE as integer hundredths.",
   "0.50 FTE is held as 50. Ten hundredths plus twenty hundredths is exactly thirty, where 0.1 + 0.2 in floating point is not."],
  ["R2", "Reserves are taken before any initiative.",
   "Business as usual and unplanned work come off the top, so what initiatives compete for is what is genuinely left."],
  ["R3", "Initiatives are allocated in strict rank order.",
   "Rank is the only priority signal. There is no scoring, no weighting, and nothing schedules itself."],
  ["R4", "All or nothing.",
   "An initiative is green only if every month it needs is fully met, for every team it needs. Otherwise it is red."],
  ["R5", "Higher rank always wins.",
   "Adding or re-ranking an initiative can turn a lower-ranked one red, including work already under way. That displacement is what the tool exists to show."],
  ["R6", "There is no pausing. Work that stops is split.",
   "Shorten the initiative to the last month delivered and create a new one for the remainder. A gap in the middle would hide the fact that it stopped."],
  ["R7", "Only the current and future months are evaluated.",
   "The past is settled. An initiative lying entirely behind the current month can never turn red. Entirely means its end month too: one whose demand has stopped but whose end is still ahead is still running."],
  ["R8", "A start cannot be moved into the past.",
   "Anything can be pushed out, including work that has already begun. Nothing can be dragged behind the clock."],
  ["R9", "A month with no supply figure counts as zero, but is labelled differently.",
   "\u201cNo supply data\u201d means nobody has said what that team has. That is not the same as saying they have none, and a shortfall tells you which it is."],
  ["R10", "Reserves may exceed supply.",
   "The cell is flagged and available capacity clamps to zero. Negative capacity is not a thing."],
  ["R11", "A deadline is a hard limit.",
   "Nothing may end after it. The editor will not offer a later end, a drag stops at it, and an import that would carry an initiative past it is refused. A bar that ends on its deadline glows red at its end, because it cannot slip at all, however much capacity there is."],
];

const SURPRISES = [
  ["A red initiative consumes nothing at all.",
   "It is not half-started and quietly holding capacity. Lower-ranked work fits around it, so the plan shows what would actually be delivered rather than a queue."],
  ["Re-ranking can turn green work red.",
   "That is the point. The cost of a new priority is made visible rather than absorbed silently."],
  ["Demand travels with the start month.",
   "The demand grid is relative to the start, and an initiative keeps its length when it moves, so moving it carries its whole profile, and its end month, with it."],
  ["The months that shade while you drag ignore lower-ranked work.",
   "They show where this initiative would be green given everything ranked above it. What it would displace below only appears once you drop it."],
  ["So does a blue start edge.",
   "It says the initiative would still be green starting earlier, by the same test as the shading: only the reserves and the work ranked above it are counted. Moving it earlier can turn something below it red."],
  ["Nothing is scheduled automatically.",
   "smolplan shows where things fit and what breaks. A human decides."],
];

function renderRules() {
  const status = (cls, label, text) =>
    [el("span", { class: `chip ${cls}` }, cls === "red" ? "\u25b2 " + label : label),
     el("span", { class: "muted" }, text)];
  const edge = (key, label, text) =>
    [el("span", { class: "edge-label" }, key, label), el("span", { class: "muted" }, text)];

  return el(
    "div",
    { class: "prose" },
    el("h2", {}, "What this is"),
    el("p", { class: "lead" },
      "smolplan answers three questions about a portfolio: what can be delivered, " +
      "when it can be delivered, and what gets displaced when priorities change. " +
      "It plans in whole months, against teams rather than named people."),

    el("h2", {}, "How a plan is worked out"),
    el("ol", {},
      el("li", {}, "Each team has an FTE supply for each month, set under ",
        el("b", {}, "Supply and reserves"), "."),
      el("li", {}, "Reserves come off the top before anything else is considered."),
      el("li", {}, "Initiatives are allocated in rank order, starting from rank 1."),
      el("li", {}, "Any initiative that cannot be ", el("b", {}, "fully"),
        " staffed turns red and consumes nothing."),
      el("li", {}, "You drag it to a month where it fits, or change what sits above it.")),

    el("h2", {}, "What the colours mean"),
    el("div", { class: "statuses" },
      status("green", "Green", "Fully staffed in every evaluated month, for every team it needs."),
      status("red", "Red", "Short in at least one month. Consumes no capacity anywhere until it fits."),
      status("past", "Past", "Lies entirely behind the current month, so it is not evaluated."),
      status("archived", "Archived", "Set aside. Excluded from the plan entirely.")),
    el("p", { class: "muted" },
      "Red bars are hatched and carry a \u25b2 as well as being red, so status never depends on colour alone."),
    el("p", { class: "muted" },
      "A bar\u2019s ends can glow too, saying which way it has room to move:"),
    el("div", { class: "statuses" },
      edge(edgeKey("glow-start"), "Blue start",
        "Green, not started yet, and would still be green starting earlier \u2014 as early "
        + "as the month in its tooltip."),
      edge(edgeKey("glow-capacity"), "Yellow end",
        "Green now, but starting a month later would leave it short. It has no room to slip."),
      edge(edgeKey("glow-deadline"), "Red end",
        "Ends on its deadline, so it cannot move later at all, whatever the capacity (R11). "
        + "A red bar gets one too."),
      edge(el("i", { class: "tick-key" }), "Red line",
        "The deadline itself: a thin line at the end of that month, in the initiative\u2019s own row.")),
    el("p", { class: "muted" },
      "An end cut off by the month range at the top is not drawn, so it does not glow. The "
      + "tooltip on a bar, and the panel that opens when you click it, say all of this in "
      + "words, so it never depends on colour either."),
    el("p", { class: "muted" },
      "On the Team capacity tab, cells shade from green when a team is idle to " +
      "red when it is fully used, so constraints stand out at a glance. The " +
      "percentage and the free FTE are written in every cell, so the colour is " +
      "a second reading of the same fact rather than the only one. Months with " +
      "no supply figure are hatched instead of shaded \u2014 unknown is not the " +
      "same as idle."),
    el("p", { class: "muted" },
      "The same ramp shades the capacity rows on the Portfolio tab. Reading " +
      "down them \u2014 supply, then what is left after reserves, then what is " +
      "left after the green initiatives \u2014 shows where the room went and " +
      "where there is still some."),

    el("h2", {}, "The rules"),
    el("table", { class: "rules" },
      el("tbody", {}, RULES.map(([id, what, why]) =>
        el("tr", {},
          el("td", { class: "id" }, id),
          el("td", {}, el("b", {}, what), el("span", { class: "why" }, why)))))),

    el("h2", {}, "Things that catch people out"),
    el("ul", {}, SURPRISES.map(([what, why]) =>
      el("li", {}, el("b", {}, what), " ", el("span", { class: "muted" }, why)))),

    el("h2", {}, "Three practical notes"),
    el("p", {},
      el("b", {}, "The month range at the top only changes what you see. "),
      el("span", { class: "muted" },
        "It applies to the portfolio, team capacity and the supply editor at " +
        "once. Narrowing it never changes a status: the plan is always worked " +
        "out over the whole horizon, so an initiative short of capacity in a " +
        "month you have hidden stays red.")),
    el("p", {},
      el("b", {}, "The current month drives everything. "),
      el("span", { class: "muted" },
        "It comes from the clock, and Settings has an override so you can push time " +
        "around and watch the rules behave. An override is flagged in the header \u2014 " +
        "blank it to go back to the real date.")),
    el("p", {},
      el("b", {}, "There is no login. "),
      el("span", { class: "muted" },
        "Anyone who can open this page can change the plan, and changes are not " +
        "attributed to anyone. Treat it as a shared whiteboard.")),
  );
}

// --- shell -------------------------------------------------------------------

// --- the month window control -----------------------------------------------

const MONTH_RANGE = "smolplan.monthRange";

function saveRange() {
  try {
    localStorage.setItem(MONTH_RANGE, JSON.stringify([monthFrom, monthTo]));
  } catch (err) {
    /* the window still works for this visit */
  }
}

function loadRange() {
  try {
    const [from, to] = JSON.parse(localStorage.getItem(MONTH_RANGE) || "[]") || [];
    monthFrom = typeof from === "string" ? from : null;
    monthTo = typeof to === "string" ? to : null;
  } catch (err) {
    monthFrom = null;
    monthTo = null;
  }
}

function renderRange() {
  const all = state.months;
  // The clock moves and the horizon can be changed, so a remembered month may
  // no longer exist. Drop it rather than showing a range nobody can see.
  if (monthFrom && !all.includes(monthFrom)) monthFrom = null;
  if (monthTo && !all.includes(monthTo)) monthTo = null;

  const shown = visibleMonths();
  const options = (chosen) => monthOptions(all, chosen);

  const from = el(
    "select",
    {
      title: "First month shown",
      onchange: (e) => {
        monthFrom = e.target.value;
        // Keep the pair in order rather than refusing the change.
        if (monthTo && mIndex(monthFrom) > mIndex(monthTo)) monthTo = monthFrom;
        saveRange();
        render();
      },
    },
    options(shown[0])
  );

  const to = el(
    "select",
    {
      title: "Last month shown",
      onchange: (e) => {
        monthTo = e.target.value;
        if (monthFrom && mIndex(monthTo) < mIndex(monthFrom)) monthFrom = monthTo;
        saveRange();
        render();
      },
    },
    options(shown[shown.length - 1])
  );

  return el(
    "span",
    { class: "range-inner" },
    el("span", { class: "muted" }, "Showing"),
    from,
    el("span", { class: "muted" }, "to"),
    to,
    rangeIsNarrowed()
      ? el(
          "button",
          {
            class: "link",
            title: `Show all ${all.length} months`,
            onclick: () => {
              monthFrom = null;
              monthTo = null;
              saveRange();
              render();
            },
          },
          "all"
        )
      : null
  );
}

function render() {
  const views = {
    portfolio: renderPortfolio,
    heatmap: renderHeatmap,
    supply: renderSupply,
    convert: renderConvert,
    rules: renderRules,
    settings: renderSettings,
  };
  // The view is rebuilt from scratch, timeline scroller included, and a new
  // scroller starts at the first month. Carried across, or every keystroke in
  // the search box and every drop of a bar would jump a plan scrolled out to
  // next year back to this month. The browser clamps it if the plan narrowed.
  const before = $("#view .tl-scroll");
  const scrolled = before ? before.scrollLeft : 0;
  setChildren($("#view"), views[view]());
  const scroller = $("#view .tl-scroll");
  if (scroller && scrolled) scroller.scrollLeft = scrolled;
  for (const button of document.querySelectorAll("#tabs button")) {
    button.classList.toggle("on", button.dataset.view === view);
  }
  setChildren($("#range"), renderRange());
  renderUndo();
  const settings = state.settings;
  setChildren($("#clock"), 
    el("span", {}, "Current month "),
    el("b", { class: settings.current_month_override ? "fake" : "" }, monthLong(settings.current_month)),
    el("span", {}, settings.current_month_override ? " (override)" : "")
  );
}

document.querySelectorAll("#tabs button").forEach((button) => {
  button.addEventListener("click", () => {
    view = button.dataset.view;
    closeDrawer();
    render();
  });
});
// Wide mode is a per-browser preference, not part of the plan, so it lives in
// localStorage. Reads and writes are guarded: a browser set to block site data
// throws on access rather than returning null.
const DRAWER_WIDE = "smolplan.drawerWide";

function setDrawerWide(on) {
  $("#drawer").classList.toggle("wide", on);
  const button = $("#drawer-expand");
  button.innerHTML = on ? "&#10529;" : "&#10530;";
  button.title = on ? "Make the panel narrow" : "Make the panel wider";
  try {
    localStorage.setItem(DRAWER_WIDE, on ? "1" : "");
  } catch (err) {
    /* nothing to do; the toggle still works for this visit */
  }
}

let startWide = false;
try {
  startWide = localStorage.getItem(DRAWER_WIDE) === "1";
} catch (err) {
  startWide = false;
}
setDrawerWide(startWide);

$("#drawer-expand").addEventListener("click", () =>
  setDrawerWide(!$("#drawer").classList.contains("wide"))
);
$("#drawer-close").addEventListener("click", closeDrawer);
document.addEventListener("keydown", (e) => e.key === "Escape" && closeDrawer());

document.addEventListener("keydown", (event) => {
  if (event.key !== "z" && event.key !== "Z") return;
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
  if (isTyping(event.target)) return;
  event.preventDefault();
  undoLast();
});

loadSideWidth();
loadRange();

api("GET", "/api/state")
  .then((data) => {
    setState(data);
    render();
  })
  .catch((err) => toast(err.message));
