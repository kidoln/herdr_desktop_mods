// Agents in priority, grouped or urgent-space views; parents take their most urgent sub-agent's place.
// A viewed done agent stays in Done until left.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Popup } from "gpui-base";
import { agents, terminals, panes, focused, spaces, settings, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, layout } from "herdr";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// Machines the person disconnected: their agents wait until Connect adds them back.
const offMachines = () => new Set(Object.keys(shared("machines.disconnected") ?? {}));
const machineOf = (address) => (address?.includes("/") ? address.split("/")[0] : null);

// To the rail, or back to the width it had. On macOS the traffic lights can
// reach past it; the tab bar reserves their room.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : 52 });
}

// "OC | fix login" reads "fix login": the command half says nothing the icon doesn't.
const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").replace(/^[\w.-]{1,16}\s*\|\s*/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  const telling = live && live !== prog && !/^[~/]|^[A-Za-z]:\\/.test(live) && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "mods/workspace-chrome/clock.svg" },
  { id: "grouped", label: "Grouped by space", icon: "mods/workspace-chrome/layers.svg" },
  { id: "urgent", label: "Urgent spaces first", icon: "mods/agents-left/flame.svg" },
];
// Urgent spaces first: blocked, then done, then working, the rest last.
const TIER = { [RANK.blocked]: 0, [RANK.done]: 1, [RANK.working]: 2 };
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };
// A short rest of the pointer before a cut name's tip opens.
const TIP_DELAY = 350;

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    this.folded = new Set();
    // Each agent's last state and when it changed (ms), kept across restarts.
    this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}");
    this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]");
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    // Text widths by element id: what a text needs untruncated and what it got.
    this.textWidths = {};
    // The open hover tip: { id, at: { x, y } } in design px inside its row.
    this.tip = null;
    // A tip still waiting out TIP_DELAY: { id, at, task }.
    this.tipWait = null;
    cx.timer.every(30000, (cx) => cx.notify());
  }

  // A repaint from an on_size_change callback is refused while the render phase
  // is still running, so it waits for the next tick.
  paint(cx) {
    try { cx.notify(); }
    catch { cx.timer.after(0, (cx) => cx.notify()); }
  }

  noteWidth(id, kind, width, cx) {
    const w = this.textWidths[id] ?? (this.textWidths[id] = { need: 0, got: 0 });
    if (Math.abs(w[kind] - width) <= 0.5) return;
    w[kind] = width;
    this.paint(cx);
  }

  // True once the text needs more room than its box gives it, so a tooltip can
  // say the whole of it.
  cut(id) {
    const w = this.textWidths[id];
    return Boolean(w) && w.need > w.got + 0.5;
  }

  // A hidden copy of `text`, laid out without a width limit, reporting how wide
  // it would be. Left inside the row so it inherits the row's font and size.
  needs(id, text, cx) {
    return div()
      .id(`${id}-need`)
      .absolute()
      .left(-10000)
      .top(0)
      .whitespace_nowrap()
      .opacity(0)
      .on_size_change((size) => this.noteWidth(id, "need", size.width, cx))
      .child(text);
  }

  // The open tip, drawn by the popup layer above the window: the popup's
  // bottom-center is pinned to a 1×1 trigger at the pointer, so the whole text
  // sits centered just above the cursor the moment the pointer rests on it.
  hoverTip(t, id, text, open, size) {
    const at = open ? this.tip.at : { x: 0, y: 0 };
    // The text that opened the tip is kept with it: a measurement at the
    // truncation edge can stop calling the text cut on a later paint, and the
    // tip must not turn into an empty box under the pointer. Prefer the text
    // this paint has, so a title that changes while the tip is up stays true.
    const body = open ? text || this.tip.text : "";
    return Popup.new(`tip-${id}`, div().id(`tip-at-${id}`).w(1).h(1).opacity(0))
      .absolute()
      .left(at.x)
      .top(at.y)
      .anchor("bottom_center")
      .when(Boolean(body), (el) => el.content(
        div().max_w(360).px(9).py(6).rounded(7).bg(t.surface).border_1().border_color(t.border)
          .text_size(size).line_height(1.4).text_color(t.foreground).child(body)));
  }

  // Opens the tip at the pointer after a short rest, unless this one is
  // already up. Moving inside the row keeps its clock and moves the tip.
  openTip(id, text, x, y, cx) {
    if (!text || this.tip?.id === id) return;
    const at = { x, y: y - 8 - 20 / (this.unit || 1) };
    if (this.tipWait?.id === id) {
      this.tipWait.at = at;
      this.tipWait.text = text;
      return;
    }
    this.tipWait?.task.cancel();
    const wait = (this.tipWait = { id, at, text });
    wait.task = cx.timer.after(TIP_DELAY, (cx) => {
      if (this.tipWait !== wait) return;
      this.tipWait = null;
      this.tip = { id, at: wait.at, text: wait.text };
      cx.notify();
    });
  }

  // Drops a tip still waiting, and closes the open one when the pointer leaves
  // its row.
  closeTip(id, hovered, cx) {
    if (hovered) return;
    if (this.tipWait?.id === id) {
      this.tipWait.task.cancel();
      this.tipWait = null;
    }
    if (this.tip?.id !== id) return;
    this.tip = null;
    cx.notify();
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  // Looking at a done agent makes it idle; it stays with Done until you leave
  // it rather than drop away under you. Any other change moves it at once.
  hold(list) {
    const cur = list.find((a) => a.focused);
    const same = cur && cur.address === this.held?.address;
    // Arriving, or any change but done turning idle, sets what it was.
    if (!same || cur.status !== "idle") this.held = cur ? { address: cur.address, rank: RANK[cur.status] ?? 0 } : null;
  }

  rank(a) {
    const sawDone = a.address === this.held?.address && this.held.rank === RANK.done && a.status === "idle";
    return sawDone ? RANK.done : RANK[a.status] ?? 0;
  }

  // Urgent spaces first: still grouped by space, but the spaces move by what
  // their agents need — blocked, then done, then working, the rest — freshest
  // first within a rank; agents inside a space keep urgency order.
  bySpaceUrgency(list, rankOf) {
    const info = new Map();
    list.forEach((a, i) => {
      const g = info.get(a.space) ?? { top: 0, at: 0, i };
      g.top = Math.max(g.top, rankOf(a));
      g.at = Math.max(g.at, this.since(a));
      info.set(a.space, g);
    });
    const place = new Map([...info.entries()]
      .sort(([, x], [, y]) => (TIER[x.top] ?? 3) - (TIER[y.top] ?? 3) || y.at - x.at || x.i - y.i)
      .map(([id], i) => [id, i]));
    return [...list].sort((x, y) =>
      place.get(x.space) - place.get(y.space) ||
      rankOf(y) - rankOf(x) ||
      this.since(y) - this.since(x) ||
      y.seq - x.seq);
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(s.icon).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact, cx) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    const name = k.name || k.template || k.program?.name || k.address;
    const nameId = `sub-name-${k.address}`;
    const tipId = `sub-${k.address}`;
    return h_flex()
      .id(`sub-${k.address}`)
      .relative()
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.peek(k.address))
      .when(this.cut(nameId), (el) => el
        .on_mouse_move((e, cx) => this.openTip(tipId, name, e.local_position.x / this.unit, e.local_position.y / this.unit, cx))
        .on_hover((on, cx) => this.closeTip(tipId, on, cx)))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .child(h_flex().w(14).mr(9).flex_none().items_center().justify_center().child(this.status(t, { status: st }, true)))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().id(nameId).flex_1().truncate().text_color(on ? t.foreground : t.muted)
        .on_size_change((size) => this.noteWidth(nameId, "got", size.width, cx))
        .child(name))
      .child(this.needs(nameId, name, cx))
      .child(this.hoverTip(t, tipId, name, this.tip?.id === tipId, 12.5));
  }

  // compact: a ! for blocked where a header already says "Needs you".
  status(t, a, compact = false) {
    const color = t[a.status] ?? t.dim;
    if (a.status === "working") return svg("mods/workspace-chrome/spinner.svg").size(12).mx(1).flex_none().text_color(t.working).spin(900);
    if (a.status === "blocked" && compact) return div().size(14).flex_none().rounded(4).bg(t.blocked + "26").text_size(10.5).font_bold().text_color(t.blocked).flex().items_center().justify_center().tooltip("Needs you").child("!");
    if (a.status === "blocked") return div().flex_none().px(6).h(18).rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).flex().items_center().child("Needs you");
    // Idle: a ring; done: a dot.
    if (a.status === "idle") return div().size(7).mx(3).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
    return div().size(7).mx(3).flex_none().rounded(4).bg(a.status === "done" ? color : t.dim + "00");
  }

  render(cx) {
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    // Mouse coordinates are window px; element sizes are design px.
    this.unit = Number(settings()?.zoom) || 1;
    const collapsed = narrow();
    const sort = sortOf();
    let list = agents();
    let all = terminals();
    const off = offMachines();
    if (off.size) {
      list = list.filter((a) => !off.has(machineOf(a.address)));
      all = all.filter((t) => !off.has(machineOf(t.address)));
    }
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    this.hold(list);
    const byPriority = sort.id === "priority";
    const byUrgency = sort.id === "urgent";
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => RANK[kidStatus(s.t, this.listed)] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    let rest = list.filter((a) => !a.pinned);
    if (byUrgency) rest = this.bySpaceUrgency(rest, rankOf);
    list = [...pinned, ...rest];
    setAgentOrder(list.map((a) => a.address));

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority, cx))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    const tabLabels = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, title(tab, leads.get(tab.id))]));
    const labels = new Map(list.map(a => [a.address, tabLabels.get(a.tab) ?? (clean(a.title) || a.program?.name || "")]));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        return h_flex()
          .id(`ag-${a.address}`)
          .h(26)
          .px(8)
          .flex_none()
          .items_center()
          .gap(4)
          .hover((s) => s.bg(t.hover))
          .on_click(() => run("pane.focus", { pane: a.pane }))
          .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)))
          .child(div().flex_1().min_w(0).whitespace_nowrap().text_right().text_size(13).text_color(t.muted).child(String(i + 1)));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      const nameId = `ag-name-${a.address}`;
      const moreId = `ag-more-${a.address}`;
      const cut = this.cut(nameId) || (full && Boolean(more) && this.cut(moreId));
      const tipText = cut ? (full && more ? `${name} \u00b7 ${more}` : name) : null;
      const tipId = `row-${a.address}`;
      return h_flex()
        .id(`ag-${a.address}`)
        .relative()
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(a.focused, (el) => el.bg(t.selected))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click(() => run("pane.focus", { pane: a.pane }))
        // The status leads the row; a fixed slot keeps icons and names aligned.
        .child(h_flex().w(14).flex_none().items_center().justify_center().child(this.status(t, a, true)))
        .when(Boolean(pic), el => el.child(div().id(`agent-fold-${a.address}`)
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(pic)))
        .child(h_flex().id(`ag-label-${a.address}`).relative().h_full().flex_1().min_w(0).gap(5).items_center()
          // A tip above the pointer after a short rest, once a part of the label no longer fits.
          .when(tipText != null, (el) => el
            .on_mouse_move((e, cx) => this.openTip(tipId, tipText, e.local_position.x / this.unit, e.local_position.y / this.unit, cx))
            .on_hover((on, cx) => this.closeTip(tipId, on, cx)))
          .child(this.hoverTip(t, tipId, tipText ?? "", this.tip?.id === tipId, 13))
          .child(div().id(nameId).min_w(0).max_w(full && more ? 120 : 200).truncate()
            .on_size_change((size) => this.noteWidth(nameId, "got", size.width, cx))
            .text_color(idle ? t.muted : t.foreground).child(name))
          .when(full && Boolean(more), el => el.child(div().id(moreId).flex_1().min_w(0).truncate()
            .on_size_change((size) => this.noteWidth(moreId, "got", size.width, cx))
            .text_color(t.dim).child(`\u00b7 ${more}`))))
        .child(this.needs(nameId, name, cx))
        .when(full && Boolean(more), el => el.child(this.needs(moreId, `\u00b7 ${more}`, cx)))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        .when(this.hovered === a.address, el => el.child(pin))
        .when(this.hovered !== a.address && Boolean(when), el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - when))));
    };

    // Groups in list order: spaces (grouped) or priority sections. Agents of a
    // space are next to each other in agents(), so neighbours make a group.
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    for (const a of rest) {
      const r = rankOf(a) || RANK.idle;
      const id = byPriority ? `sec-${r}` : `sp-${a.space}`;
      if (groups.at(-1)?.id === id) groups.at(-1).members.push(a);
      else groups.push({ id, label: byPriority ? SECTION[r] : a.space_name || "", status: byPriority ? SECTION_STATUS[r] : null, members: [a] });
    }
    // Urgent spaces: the header says which space needs what, so the order reads.
    if (byUrgency) for (const g of groups) {
      if (g.id === "pinned") continue;
      g.status = SECTION_STATUS[g.members.reduce((m, a) => Math.max(m, rankOf(a)), 0)] ?? null;
    }

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    const header = (g) => {
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || byUrgency || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    const rows = collapsed
      ? list.flatMap(withKids)
      : groups.flatMap((g) => [header(g), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]);

    return v_flex()
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .when(!collapsed, (el) =>
        el.child(
          h_flex()
            .px(16)
            .h(41)
            .pt(14)
            .pb(5)
            .flex_none()
            .items_center()
            .justify_between()
            .child(div().text_size(11.5).font_medium().text_color(t.dim).child("Agents"))
            .child(
              div()
                .id("ag-sort")
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(() => openOverlay({ mod: "agents-left", kind: "popup", width: 200, height: 171, props: { sortMenu: true } }))
                .tooltip(`Sort agents: ${sort.label}`)
                .child(svg(sort.icon).size(14)),
            ),
        ),
      )
      .when(list.length === 0 && !collapsed, (el) =>
        el.child(div().px(12).text_size(12).text_color(t.dim).child("No agent status yet. Agents show up here when they report their status. Older versions and agents inside tmux may not.")),
      )
      .child(v_flex().id("ag-list").flex_1().min_h(0).px(collapsed ? 0 : 8).overflow_y_scrollbar().mode("scrolling").children(rows))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
