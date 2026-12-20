import { CustomEditor, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth, TuiAltScreen, TuiMainScreen, visibleWidth, type EditorComponent, type TUI } from "@earendil-works/pi-tui";
import { Board, type BoardSource, boardStatus, channelLabel, connected, single, workerInfo } from "./board.ts";
import type { State } from "./types.ts";

const widget = "pi-swarm";
const dismissible = (state: State) => state.stopped || state.done || !state.members.some(m => m.role === "coordinator" && m.state === "working");
const marker = (state: State) => `${state.id}:${state.posts.at(-1)?.id ?? 0}:${state.done}:${!!state.stopped}`;

function summary(source: BoardSource, state: State, agents: boolean): string {
  const status = boardStatus(source, state);
  const pending = connected(source, state) ? source.pending() : 0;
  const lines = [`Swarm board "${single(state.title)}" · ${state.posts.length} posts${status ? ` · ${status}` : ""}`, single(state.goal)];
  for (const m of state.members) {
    lines.push([`@${m.name}`, m.state, m.model, workerInfo(m), m.error || m.progress || m.brief].filter(Boolean).map(single).join(" · "));
  }
  if (!agents) {
    for (const post of state.posts.slice(-10)) {
      lines.push(`#${post.id} ${single(post.from)}${channelLabel(post)}: ${single(post.text)}`);
    }
  }
  if (pending) lines.push(`${pending} requests waiting`);
  // truncateToWidth can append ANSI resets even to an otherwise plain string.
  return lines.map(line => single(truncateToWidth(line, 500, "…"))).join("\n");
}

// Both Pi renderers expose focus, though the smaller TUI interface doesn't require it.
function focused(tui: TUI) {
  return tui instanceof TuiMainScreen || tui instanceof TuiAltScreen ? tui.getFocusedComponent() : undefined;
}

// getEditorComponent() exposes a factory, not the mounted instance. Check the
// focused component's editor contract too: the factory stays set during dialogs.
function isPrompt(target: Partial<EditorComponent>, ui: ExtensionContext["ui"]): boolean {
  return target instanceof CustomEditor || (!!ui.getEditorComponent()
    && typeof target.getText === "function" && typeof target.setText === "function" && typeof target.handleInput === "function");
}

export class SwarmUI {
  private readonly ctx: ExtensionContext;
  private readonly source: BoardSource;
  private board?: Board;
  private busy = false;
  private disposed = false;
  private dismissed?: { marker: string; working: Set<string>; pending: number };
  private tray?: TUI;
  private unsubscribe?: () => void;
  // Empty string selects the swarm row. Track workers by name, never by a moving row number.
  private selected?: string;

  constructor(ctx: ExtensionContext, source: BoardSource) {
    this.ctx = ctx;
    this.source = source;
  }

  update(): void {
    if (this.disposed || this.ctx.mode !== "tui") return;
    const state = this.source.state();
    if (this.board) {
      if (state?.id === this.board.id) this.board.update(state);
      else this.board.close();
    }
    if (!state || this.stillDismissed(state)) {
      this.removeTray();
      return;
    }
    this.dismissed = undefined;
    if (!connected(this.source, state) || (this.selected && !this.workers(state).some(m => m.name === this.selected))) this.selected = undefined;
    if (this.tray) {
      this.tray.requestRender();
      return;
    }
    this.ctx.ui.setWidget(widget, (tui, theme) => {
      this.tray = tui;
      this.unsubscribe = this.ctx.ui.onTerminalInput(data => this.handleTray(data));
      return {
        render: width => this.renderTray(theme, width),
        invalidate() {},
        dispose: () => this.detach(),
      };
    }, { placement: "belowEditor" });
  }

  private stillDismissed(state: State): boolean {
    const hidden = this.dismissed;
    if (!hidden || marker(state) !== hidden.marker) return false;
    if (!connected(this.source, state)) return true;
    // A DM or a fresh approval can start work without adding a public post.
    const pending = this.source.pending();
    if (pending > hidden.pending) return false;
    hidden.pending = pending;
    for (const m of state.members) {
      if (m.state !== "working") hidden.working.delete(m.name);
      else if (!hidden.working.has(m.name)) return false;
    }
    return true;
  }

  dismiss(): void {
    if (this.disposed) return;
    const state = this.source.state();
    if (!state || !dismissible(state)) return;
    const working = new Set(state.members.filter(m => m.state === "working").map(m => m.name));
    this.dismissed = { marker: marker(state), working, pending: connected(this.source, state) ? this.source.pending() : 0 };
    this.removeTray();
  }

  private detach(): void {
    this.selected = undefined;
    this.tray = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private removeTray(): void {
    if (!this.tray) return;
    this.detach();
    this.ctx.ui.setWidget(widget, undefined);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.board?.close();
    this.removeTray();
  }

  open(view: "board" | "agents" = "board"): Promise<void> {
    return this.show(view);
  }

  private async show(view: "board" | "agents", worker?: string): Promise<void> {
    if (this.disposed || this.busy || !this.ctx.hasUI) return;
    const { ui, mode } = this.ctx;
    const state = this.source.state();
    if (!state) return ui.notify("No swarm in this conversation.", "info");
    if (mode !== "tui") return ui.notify(summary(this.source, state, view === "agents"), "info");
    this.busy = true;
    this.selected = undefined;
    try {
      const answer = await ui.custom<boolean>((tui, theme, keys, done) => {
        const target = focused(tui);
        if (this.disposed || tui.hasOverlay() || (target && !isPrompt(target, ui))) {
          done(false);
          if (!this.disposed) ui.notify("Close the current dialog before opening the swarm board.", "warning");
          return { render: () => [], invalidate() {} };
        }
        this.board = new Board({ tui, theme, keys, source: this.source, done }, state, view === "agents", worker);
        return this.board;
      }, { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } });
      // Approval dialogs use Pi's editor slot. Never present one behind the overlay.
      if (answer && !this.disposed && this.source.state()?.id === state.id && connected(this.source, state)) await this.source.answer();
    } catch (error) {
      if (!this.disposed) ui.notify(single(String(error)), "error");
    } finally {
      this.board?.dispose();
      this.board = undefined;
      this.busy = false;
    }
  }

  private workers(state: State) {
    // Keep the prompt usable and never offer keyboard focus to a hidden worker row.
    if (!this.tray || this.tray.terminal.rows < 12 || !connected(this.source, state)) return [];
    // Keep a completed swarm compact until the user navigates its tray.
    const expand = state.done && this.selected !== undefined;
    return state.members.filter(m => m.role !== "coordinator" && (m.state === "working" ||
      (expand && m.role !== "monitor" && m.state !== "killed")));
  }

  private handleTray(data: string): { consume: true } | undefined {
    const tui = this.tray;
    const down = matchesKey(data, "down");
    if (!tui || isKeyRelease(data) || (this.selected === undefined && !down)) return;
    const state = this.source.state();
    const editor = focused(tui);
    if (this.busy || !state || !connected(this.source, state) || tui.hasOverlay() || !(editor instanceof CustomEditor)
      || !editor.focused || editor.isShowingAutocomplete() || this.ctx.ui.getEditorComponent() || this.ctx.ui.getEditorText()) {
      this.selected = undefined;
      return;
    }
    const rows = ["", ...this.workers(state).map(m => m.name)];
    const index = this.selected === undefined ? -1 : rows.indexOf(this.selected);
    if (down) this.selected = rows[Math.min(rows.length - 1, index + 1)];
    else if (matchesKey(data, "up")) this.selected = rows[index - 1];
    else if (matchesKey(data, "escape")) this.selected = undefined;
    else if (matchesKey(data, "enter") && index >= 0) {
      if (this.selected) void this.show("agents", this.selected);
      else void this.open();
    } else {
      this.selected = undefined;
      tui.requestRender();
      return;
    }
    tui.requestRender();
    return { consume: true };
  }

  private renderTray(theme: Theme, width: number): string[] {
    const state = this.source.state();
    if (!state || !this.tray || width <= 0) return [];
    const status = boardStatus(this.source, state);
    const live = connected(this.source, state);
    const color = !live ? "muted" : state.done ? "success" : "warning";
    const prefix = (name: string) => (this.selected === name ? theme.fg("accent", "> ") : "  ") + theme.fg(color, "● ");
    const post = state.posts.at(-1);
    const pending = live ? this.source.pending() : 0;
    const count = ` · ${state.posts.length} posts`;
    const lead = prefix("") + (status ? theme.fg(color, `${status} · `) : "") + "Swarm(";
    const title = single(state.title);
    const author = post ? `  ${single(post.from)}${channelLabel(post)}: ` : "";
    const text = post ? single(post.text).trim() : "";
    // Reserve the author and a readable excerpt before spending columns on shortcuts.
    const preview = visibleWidth(author) + Math.min(16, visibleWidth(text));
    const minimum = Math.min(12, visibleWidth(title)) + preview;
    let hints = pending ? theme.fg("warning", ` · ${pending} waiting · alt+j answer`) : "";
    let room = width - visibleWidth(lead + ")" + count + hints);
    const shortcuts = [` · ${theme.fg("accent", "alt+s")} board`];
    if (dismissible(state)) shortcuts.push(` · ${theme.fg("accent", "alt+x")} dismiss`);
    for (const hint of shortcuts) {
      const size = visibleWidth(hint);
      if (room - size < minimum) break;
      hints += hint;
      room -= size;
    }
    const titleWidth = post ? Math.min(Math.floor(room / 2), room - preview) : room;
    const shortTitle = truncateToWidth(title, Math.max(4, titleWidth), "…");
    const latest = truncateToWidth(author + text, room - visibleWidth(shortTitle), "…");
    const lines = [lead + shortTitle + ")" + theme.fg("muted", latest) + theme.fg("dim", count) + hints];
    const workers = this.workers(state);
    const first = Math.max(0, workers.findIndex(m => m.name === this.selected) - 1);
    for (const m of workers.slice(first, first + 2)) {
      const name = single(m.name);
      const label = width < 60 ? `@${name}` : `Agent(worker: Swarm Worker (${name}))`;
      const progress = (state.done ? `${m.state} · ` : "") + single(m.progress || m.brief);
      lines.push(prefix(m.name) + `${label}  ` + theme.fg("muted", progress));
    }
    if (workers.length > 2) {
      const rest = workers.length - first - 2;
      lines.push(theme.fg("muted", `  ${rest ? `↓ ${rest}` : `↑ ${first}`} more`));
    }
    return lines.map(line => truncateToWidth(line, width, "…"));
  }
}
