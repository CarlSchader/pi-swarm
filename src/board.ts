import { getMarkdownTheme, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Input, Markdown, matchesKey, replaceControlCharacters, stripTerminalSequences,
  truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type TUI,
} from "@earendil-works/pi-tui";
import type { Member, Post, State } from "./types.ts";

export interface BoardSource {
  state(): State | undefined;
  connected?(): boolean;
  transcript(name: string): string[];
  pending(): number;
  direct(name: string, text: string): void;
  answer(): Promise<void>;
}

export function connected(source: BoardSource, state: State) {
  return !state.stopped && (source.connected?.() ?? true);
}

export function boardStatus(source: BoardSource, state: State) {
  if (state.stopped) return "Stopped";
  if (!connected(source, state)) return "Read-only";
  return state.done ? "Done" : "";
}

// Board text, including tool output and pasted input, is not trusted terminal markup.
export function single(text: string): string {
  return replaceControlCharacters(stripTerminalSequences(text)).replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
}

function multiline(text: string): string {
  return text.replace(/\r\n?/g, "\n").replaceAll("\t", "   ").split("\n").map(single).join("\n");
}

export function channelLabel(post: Post): string {
  return post.channel ? ` #${single(post.channel)}` : "";
}

function clock(post: Post, seconds = false): string {
  return new Date(post.time).toTimeString().slice(0, seconds ? 8 : 5);
}

function age(post: Post): string {
  const minutes = Math.floor((Date.now() - post.time) / 60_000);
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
}

function status(theme: Theme, member: Member): string {
  switch (member.state) {
    case "working": return theme.fg("success", theme.bold("● working"));
    case "waiting": return theme.fg("muted", "○ waiting");
    case "paused": return theme.fg("warning", "Ⅱ paused");
    case "killed": return theme.fg("dim", "× killed");
  }
}

export function workerInfo(m: Member): string {
  if (m.role !== "worker" && m.role !== "verifier") return "";
  const wait = m.wait?.mentions_only === false ? "any relevant post" : "mentions only";
  const since = m.wait?.since === undefined ? "" : ` since #${m.wait.since}`;
  return [`owner @${m.owner ?? "coordinator"}`, `workspace ${m.workspace ?? (m.isolated ? "share" : "inherit")}`,
    m.channels?.map(c => `#${c}`).join(", "), (m.wait || m.state === "waiting") && `wait: ${wait}${since}`]
    .filter(Boolean).join(" · ");
}

function details(member: Member, width: number, state: State): string[] {
  const fields = [member.role, member.model, member.group && `@${member.group}`,
    member.isolated && "isolated", member.readOnly && "read only", member.forkFrom && `fork of @${member.forkFrom}`];
  const channels = member.role === "coordinator" ? (state.channels ?? []).map(c =>
    `#${c.name}${c.archived ? " (archived)" : ""} · @${c.creator}${c.topic ? ` · ${c.topic}` : ""}`) : [];
  return [fields.filter(Boolean).join(" · "), workerInfo(member), member.error, member.progress, member.brief, ...channels]
    .flatMap(text => text ? wrapTextWithAnsi(multiline(text), width) : []);
}

// Reserve space for the selected item's inline expansion before windowing the list.
function windowed<T>(items: T[], index: number, height: number, extra: string[], row: (item: T, selected: boolean) => string): string[] {
  const count = Math.max(1, height - extra.length);
  const start = Math.max(0, Math.min(index - Math.floor(count / 2), items.length - count));
  const lines = items.slice(start, start + count).map((item, i) => row(item, start + i === index));
  if (extra.length) lines.splice(index - start + 1, 0, ...extra.slice(0, height - count).map(line => `    ${line}`));
  return lines;
}

const names = new Intl.Collator(undefined, { numeric: true });
type Pane = "Roster" | "Posts" | "Message";
interface Conversation {
  name: string;
  offset: number;
  follow: boolean;
  input?: Input;
  notice?: string;
  cache?: { width: number; live: boolean; lines: string[] };
}
interface Host {
  tui: TUI;
  theme: Theme;
  keys: KeybindingsManager;
  source: BoardSource;
  done(answer: boolean): void;
}

export class Board implements Component {
  focused = false;
  readonly id: string;
  private readonly host: Host;
  private readonly clock: NodeJS.Timeout;
  private state: State;
  private pane: Pane;
  private zoom: boolean;
  private message = true;
  private follow = true;
  private filter?: string;
  private beforeFilter = 0;
  private expanded = false;
  private showDetails = false;
  private roster: Member[] = [];
  private member = 0;
  private nameWidth = 0;
  private posts: Post[] = [];
  private post = 0;
  private offset = 0;
  private conversation?: Conversation;
  private readonly markdown = new Markdown("", 0, 0, getMarkdownTheme());
  private lastPost?: Post;
  private closed = false;

  constructor(host: Host, state: State, agents: boolean, name?: string) {
    this.host = host;
    this.id = state.id;
    this.state = state;
    this.pane = agents ? "Roster" : "Posts";
    this.zoom = agents;
    this.update(state);
    if (agents) {
      this.member = Math.max(0, this.roster.findIndex(m => name ? m.name === name : m.role === "worker" || m.role === "verifier"));
      if (name) this.conversation = { name, offset: 0, follow: true };
    }
    // Keep relative timestamps fresh even while everyone is waiting.
    this.clock = setInterval(() => host.tui.requestRender(), 30_000).unref();
  }

  update(state: State): void {
    this.state = state;
    if (this.conversation) this.conversation.cache = undefined;
    const selected = this.roster[this.member]?.name;
    this.roster = [...state.members].sort((a, b) => Number(b.role === "coordinator") - Number(a.role === "coordinator")
      || names.compare(a.name, b.name));
    this.member = Math.max(0, this.roster.findIndex(m => m.name === selected));
    this.nameWidth = Math.max(1, ...this.roster.map(m => visibleWidth(single(m.name))));
    const name = this.filter;
    this.posts = name ? state.posts.filter(p => p.from === name || p.to.includes(name)) : state.posts;
    // Never move the selection out from under an open conversation.
    this.select(this.follow && !this.conversation ? this.posts.length - 1 : this.post);
    this.host.tui.requestRender();
  }

  private select(index: number): void {
    const next = Math.max(0, Math.min(this.posts.length - 1, index));
    if (next !== this.post) {
      this.expanded = false;
      this.offset = 0;
    }
    this.post = next;
  }

  private toggleFilter(name?: string): void {
    if (this.filter) {
      this.filter = undefined;
      this.post = this.beforeFilter;
    } else if (name) {
      this.beforeFilter = this.post;
      this.filter = name;
      // Stay near the selected post even when the entire filtered feed fits on screen.
      const id = this.posts[this.post]?.id;
      this.post = this.posts.filter(p => p.id <= id && (p.from === name || p.to.includes(name))).length - 1;
    }
    this.expanded = false;
    this.offset = 0;
    this.update(this.state);
  }

  close(answer = false): void {
    if (this.closed) return;
    this.dispose();
    this.host.done(answer);
  }

  dispose(): void {
    this.closed = true;
    clearInterval(this.clock);
  }

  invalidate(): void {
    if (this.conversation) this.conversation.cache = undefined;
    this.markdown.invalidate();
  }

  private canMessage(member: Member): boolean {
    return connected(this.host.source, this.state) && member.state !== "killed" && (member.role === "worker" || member.role === "verifier");
  }

  private compose(view: Conversation, data: string, submit: boolean, cancel: boolean): void {
    const input = view.input!;
    view.notice = undefined;
    if (cancel) {
      view.input = undefined;
    } else if (submit) {
      const text = input.getValue().trim();
      if (!text) return;
      const member = this.roster.find(m => m.name === view.name);
      if (!member || !this.canMessage(member)) {
        view.notice = "This worker can no longer receive messages.";
        return;
      }
      try {
        this.host.source.direct(view.name, text);
        view.input = undefined;
        view.notice = `Sent privately to @${single(view.name)}`;
        view.follow = true;
      } catch (error) {
        view.notice = single(String(error));
      }
    } else {
      input.handleInput(data);
      const clean = single(input.getValue());
      if (clean !== input.getValue()) input.setValue(clean);
    }
  }

  private get singlePane(): boolean {
    return this.zoom || this.host.tui.terminal.rows < 14;
  }

  handleInput(data: string): void {
    if (this.closed || !this.focused) return;
    const { keys, tui, source } = this.host;
    if (source.state()?.id !== this.id) return this.close();
    const cancel = keys.matches(data, "tui.select.cancel");
    const enter = keys.matches(data, "tui.select.confirm");
    const view = this.conversation;
    const roster = this.pane === "Roster";
    const name = roster ? this.roster[this.member]?.name : this.posts[this.post]?.from;
    const up = matchesKey(data, "k") || keys.matches(data, "tui.select.up");
    const down = matchesKey(data, "j") || keys.matches(data, "tui.select.down");
    const first = matchesKey(data, "g");
    const last = matchesKey(data, "shift+g");
    const move = (index: number) => first ? 0 : last ? Infinity : Math.max(0, index + (up ? -1 : 1));

    if (view?.input && connected(source, this.state)) {
      this.compose(view, data, keys.matches(data, "tui.input.submit"), cancel);
    } else if (matchesKey(data, "q")) {
      return this.close();
    } else if (matchesKey(data, "alt+j") && connected(source, this.state) && source.pending()) {
      return this.close(true);
    } else if (view) {
      const member = this.roster.find(m => m.name === view.name);
      if (cancel) {
        this.conversation = undefined;
        if (this.post < this.posts.length - 1) this.follow = false;
      } else if (up || down || first || last) {
        view.offset = move(view.offset);
        view.follow = last;
      } else if ((matchesKey(data, "m") || enter) && member && this.canMessage(member)) {
        view.notice = undefined;
        view.input = new Input();
      }
    } else if (cancel) {
      if (this.zoom) this.zoom = false;
      else if (this.pane === "Message") this.pane = "Posts";
      else if (this.filter) this.toggleFilter();
      else if (roster && this.showDetails) this.showDetails = false;
      else return this.close();
    } else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      const panes: Pane[] = ["Roster", "Posts"];
      if (this.message) panes.push("Message");
      const step = matchesKey(data, "tab") ? 1 : -1;
      this.pane = panes[(panes.indexOf(this.pane) + step + panes.length) % panes.length];
    } else if (matchesKey(data, "o") && name) {
      this.conversation = { name, offset: 0, follow: true };
    } else if (matchesKey(data, "z")) {
      this.zoom = !this.zoom;
    } else if (matchesKey(data, "f")) {
      this.follow = !this.follow;
      if (this.follow) this.select(this.posts.length - 1);
    } else if (matchesKey(data, "p")) {
      this.toggleFilter(name);
    } else if (enter && roster) {
      this.showDetails = !this.showDetails;
    } else if (enter && this.singlePane) {
      // Only the focused pane is drawn. Keep Message reachable by Tab and on resize.
      this.message = true;
      this.pane = this.pane === "Posts" ? "Message" : "Posts";
    } else if (enter && this.pane === "Posts") {
      this.message = !this.message;
    } else if (matchesKey(data, "space") && this.pane === "Posts") {
      this.expanded = !this.expanded;
    } else if (this.pane === "Message" && (matchesKey(data, "[") || matchesKey(data, "]"))) {
      this.select(this.post + (matchesKey(data, "[") ? -1 : 1));
      if (this.post < this.posts.length - 1) this.follow = false;
    } else if (up || down || first || last) {
      if (roster) this.member = Math.max(0, Math.min(this.roster.length - 1, move(this.member)));
      else if (this.pane === "Message") this.offset = move(this.offset);
      else {
        this.select(move(this.post));
        if (this.post < this.posts.length - 1) this.follow = false;
      }
    } else return;
    tui.requestRender();
  }

  private heading(pane: Pane, info: string): string {
    const { theme } = this.host;
    return theme.fg(this.pane === pane ? "accent" : "text", theme.bold(pane)) + theme.fg("muted", ` · ${info}`);
  }

  private header(width: number, rows: number, overview: boolean): string[] {
    const { theme } = this.host;
    const { posts, title, goal } = this.state;
    const status = boardStatus(this.host.source, this.state);
    const queen = overview && width >= 60 && rows >= 35;
    const lead = theme.fg("accent", theme.bold((queen ? "" : "🐝 ") + (width >= 48 ? "Swarm board " : "")));
    const flag = this.follow ? "on" : "off";
    const info = (width < 36 ? ` · ${posts.length} · ` : ` · ${posts.length} posts · `)
      + theme.fg(this.follow ? "success" : "muted", width < 36 ? `f:${flag}` : `[follow: ${flag}]`)
      + (status ? theme.fg(status === "Done" ? "success" : "muted", ` · ${status}`) : "");
    const room = width - visibleWidth(lead + info) - (queen ? 12 : 0);
    const lines = [lead + theme.bold(truncateToWidth(`"${single(title)}"`, room, "…")) + info];
    if (!overview) return lines;

    const tasks = this.roster.filter(m => (m.role === "worker" || m.role === "verifier") && m.state !== "killed");
    const complete = tasks.filter(m => {
      if (/^(?:done|completed?|verified)$/i.test(m.progress ?? "") || /^\[done\](?:\s|$)/i.test(m.progress ?? "")) return true;
      if (m.state !== "waiting" || m.progress) return false;
      const last = posts.findLast(p => p.from === m.name || p.to.includes(m.name));
      return last?.from === m.name && /^(?:@#?[\w-]+\s+)*\[done\](?:\s|$)/i.test(last.text.trim());
    });
    const blocked = tasks.filter(m => m.state === "paused" || /^(blocked|failed)/i.test(m.progress ?? ""));
    lines.push(theme.bold("Overview") + theme.fg("muted", ` · ${complete.length} of ${tasks.length} tasks done`)
      + (blocked.length ? theme.fg("warning", ` · ${blocked.length} blocked`) : ""));
    lines.push(theme.fg("muted", "Goal: ") + single(goal));
    for (const task of tasks.slice(0, 6)) {
      const marker = blocked.includes(task) ? theme.fg("warning", "!") : complete.includes(task) ? theme.fg("success", "✓")
        : task.state === "working" ? theme.fg("success", "●") : "○";
      lines.push(`  ${marker} ${single(task.name)} · ${single(task.progress || task.state)}  ` + theme.fg("muted", single(task.brief)));
    }
    if (queen) {
      const wing = theme.fg("muted", "▟█▙");
      lines[0] = theme.fg("warning", "   ▀▄▀▄▀    ") + lines[0];
      lines[1] = wing + theme.fg("warning", "▐█▀█▌") + wing + " " + lines[1];
      lines[2] = theme.fg("warning", "   ▀▄█▄▀    ") + lines[2];
    }
    return lines;
  }

  private renderRoster(width: number, height: number): string[] {
    const { theme } = this.host;
    const same = this.roster.every(m => m.model === this.roster[0].model);
    const waiting = this.roster.filter(m => m.state === "waiting").length;
    const info = `${this.roster.length} members, ${waiting} waiting` + (same && this.roster.length ? ` · all on ${single(this.roster[0].model)}` : "");
    const selected = this.roster[this.member];
    const extra = this.showDetails && selected ? details(selected, Math.max(1, width - 4), this.state) : [];
    const nameWidth = Math.min(Math.max(1, width - 16), this.nameWidth);
    const lines = windowed(this.roster, this.member, height, extra, (m, chosen) => {
      const active = chosen && this.pane === "Roster";
      const prefix = (active ? "> " : "  ") + (m.state === "killed" ? "   " : "🐝 ");
      const name = prefix + truncateToWidth(single(m.name), nameWidth, "…", true);
      const last = this.state.posts.findLast(p => p.from === m.name);
      const owner = m.owner && m.owner !== "coordinator" ? `  owner @${single(m.owner)}` : "";
      const meta = owner + (last ? `  posted ${age(last)}` : "") + (same ? "" : `  ${single(m.model)}`);
      return (active ? theme.fg("accent", theme.bold(name)) : name) + `  ${status(theme, m)}` + theme.fg("muted", meta);
    });
    return [this.heading("Roster", info), ...lines];
  }

  private renderPosts(width: number, height: number): string[] {
    const { theme } = this.host;
    let info = this.filter ? `@${single(this.filter)} · ${this.posts.length} of ${this.state.posts.length}` : `${this.posts.length} total`;
    for (const c of this.state.channels ?? []) info += ` · #${single(c.name)}${c.archived ? " (archived)" : ""}`;
    const selected = this.posts[this.post];
    const extra = this.expanded && selected && height > 1 ? wrapTextWithAnsi(multiline(selected.text), Math.max(1, width - 4)) : [];
    const lines = windowed(this.posts, this.post, height, extra, (p, chosen) => {
      const time = width >= 40 ? ` ${clock(p)}` : "";
      const author = truncateToWidth(single(p.from), Math.min(this.nameWidth, Math.max(1, Math.floor(width / 4))), "…", width >= 70);
      const id = String(p.id).padEnd(width >= 70 ? 3 : 1);
      const prefix = `${chosen ? ">" : " "} #${id}${time} ${author}${channelLabel(p)}`;
      const label = theme.fg(chosen ? "accent" : "text", theme.bold(prefix));
      if (chosen && extra.length) return label;
      const text = truncateToWidth(single(p.text), width, "…");
      return label + " " + (p.to.length ? text.replace(/@#?[\w-]+/g, mention => theme.fg("syntaxType", mention)) : theme.fg("muted", text));
    });
    if (!lines.length) lines.push(theme.fg("muted", "  No posts yet"));
    return [this.heading("Posts", info), ...lines];
  }

  private renderMessage(width: number, height: number): string[] {
    const { theme } = this.host;
    const post = this.posts[this.post];
    if (!post) return [this.heading("Message", "No post selected")];
    if (post !== this.lastPost) {
      this.markdown.setText(multiline(post.text));
      this.lastPost = post;
    }
    const inner = Math.max(1, width - 2);
    let text: readonly string[];
    try {
      text = this.markdown.render(inner);
    } catch {
      // A malformed Markdown block must not take down the host TUI.
      text = [theme.fg("warning", "Plain text (Markdown unavailable)"), ...wrapTextWithAnsi(multiline(post.text), inner)];
    }
    this.offset = Math.min(this.offset, Math.max(0, text.length - height));
    const end = Math.min(text.length, this.offset + height);
    const info = `#${post.id} ${single(post.from)}${channelLabel(post)} · ${clock(post, true)} · lines ${Math.min(this.offset + 1, end)}–${end} of ${text.length}`;
    return [this.heading("Message", info), ...text.slice(this.offset, end).map(line => `  ${line}`)];
  }

  private pending(): string | undefined {
    if (!connected(this.host.source, this.state)) return;
    const count = this.host.source.pending();
    if (!count) return;
    const action = this.conversation?.input ? "esc cancel draft" : "alt+j answer · q return to prompt";
    return this.host.theme.fg("warning", `${count} request${count === 1 ? "" : "s"} waiting · ${action}`);
  }

  private footer(width: number): string[] {
    const { theme } = this.host;
    const post = this.posts[this.post];
    const status = this.pane === "Roster" ? `Member ${this.member + 1}/${this.roster.length}`
      : post ? `Post ${this.post + 1}/${this.posts.length} (seq #${post.id} by ${single(post.from)} at ${clock(post, true)}, ${age(post)})` : "No posts";
    const hints = [["tab", "switch pane"]];
    if (this.pane === "Roster") hints.push(["enter", "details"]);
    if (this.pane === "Message") {
      if (this.singlePane) hints.push(["enter", "back to posts"]);
      hints.push(["[ ]", "step"]);
    }
    if (this.pane === "Posts") {
      hints.push(["enter", !this.singlePane && this.message ? "hide message" : "show message"], ["space", this.expanded ? "collapse" : "expand"]);
    }
    hints.push(["p", this.filter ? "clear" : "filter"], ["o", "open"], ["f", "follow"],
      ["z", this.zoom ? "restore" : "zoom"], ["esc", "back"], ["q", "close"]);
    const key = (name: string) => theme.fg("accent", theme.bold(name));
    const keys = hints.map(([name, label]) => key(name) + theme.fg("dim", ` ${label}`));
    let controls = keys.join(theme.fg("dim", " · "));
    if (visibleWidth(controls) + 2 > width) controls = keys.join(" ");
    if (visibleWidth(controls) + 2 > width) controls = hints.map(([name]) => key(name)).join("  ");
    return [this.pending() ?? theme.fg("muted", status), "  " + controls];
  }

  private renderConversation(view: Conversation, width: number, rows: number): string[] {
    const { source, theme } = this.host;
    const m = this.roster.find(member => member.name === view.name);
    if (!m) return ["Member no longer available · esc back"];
    const live = connected(source, this.state);
    if (!live) {
      view.input = undefined;
      view.notice = undefined;
    }
    if (view.cache?.width !== width || view.cache.live !== live) {
      const lines = [...details(m, width, this.state), ""];
      if (!live || m.role === "coordinator" || m.role === "monitor") {
        lines.push(theme.bold("Public posts") + (live && m.role === "coordinator" ? " · q return to coordinator chat" : ""));
        for (const p of this.state.posts) {
          if (p.from === m.name) lines.push(...wrapTextWithAnsi(`#${p.id}${channelLabel(p)} ${multiline(p.text)}`, width));
        }
      } else {
        lines.push(theme.bold("Conversation"));
        try {
          for (const text of source.transcript(m.name)) lines.push(...wrapTextWithAnsi(multiline(text), width));
        } catch (error) {
          lines.push(theme.fg("error", `Transcript unavailable: ${single(String(error))}`));
        }
      }
      view.cache = { width, lines, live };
    }
    const text = view.cache.lines;
    const footer = [view.notice, this.pending()].filter((line): line is string => !!line);
    if (view.input) {
      view.input.focused = this.focused;
      footer.push(theme.fg("accent", `Private to @${single(m.name)} · enter send · esc cancel`), ...view.input.render(width));
    } else {
      const hint = this.canMessage(m) ? "m message privately · " : "";
      footer.push(theme.fg("dim", `${hint}j/k scroll · g/G first/last · esc back · q close`));
    }
    const height = Math.max(0, rows - 2 - footer.length);
    const bottom = Math.max(0, text.length - height);
    view.offset = view.follow ? bottom : Math.min(view.offset, bottom);
    const body = text.slice(view.offset, view.offset + height);
    const badge = live ? "" : ` · ${boardStatus(source, this.state)}`;
    const head = theme.fg("accent", theme.bold(`🐝 @${single(m.name)}${badge}`)) + `  ${status(theme, m)}  ${single(m.model)}`;
    return [head, theme.fg("border", "─".repeat(width)), ...body, ...Array(height - body.length).fill(""), ...footer].slice(-rows);
  }

  render(width: number): string[] {
    // An inline Pi permission dialog can take focus without removing the overlay.
    if (!this.focused || this.closed || width <= 0) return [];
    const { tui, theme } = this.host;
    const rows = Math.max(1, tui.terminal.rows);
    const clip = (line: string) => truncateToWidth(line, width, "…");
    if (this.conversation) return this.renderConversation(this.conversation, width, rows).map(clip);
    const solo = this.singlePane;
    const tiny = rows < 9;
    // At short heights spend the separator rows on content, not borders.
    const separators = !tiny && (solo || rows >= 18);
    const lines = tiny ? [] : this.header(width, rows, !solo && rows >= 28);
    const border = theme.fg("border", "─".repeat(width));
    const footer = tiny ? this.footer(width).slice(0, Math.max(0, rows - 4)) : [border, ...this.footer(width)];
    const panes: Pane[] = solo ? [this.pane] : this.message ? ["Roster", "Posts", "Message"] : ["Roster", "Posts"];
    let free = Math.max(1, rows - lines.length - panes.length * (separators ? 2 : 1) - footer.length);
    for (const pane of panes) {
      let height = free;
      if (!solo && pane === "Roster") {
        height = Math.min(this.roster.length + (this.showDetails ? 4 : 0), Math.ceil(free / panes.length));
      } else if (!solo && pane === "Posts" && this.message) {
        const share = Math.ceil(free / 2);
        height = this.expanded ? Math.max(3, share) : Math.min(Math.max(1, this.posts.length), share);
      }
      const content = pane === "Roster" ? this.renderRoster(width, height)
        : pane === "Posts" ? this.renderPosts(width, height) : this.renderMessage(width, height);
      if (separators) lines.push(border);
      lines.push(...content);
      free -= content.length - 1;
    }
    while (lines.length + footer.length < rows) lines.push("");
    return [...lines, ...footer].slice(0, rows).map(clip);
  }
}
