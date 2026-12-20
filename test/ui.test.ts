import assert from "node:assert/strict";
import test from "node:test";
import { CustomEditor, initTheme, type ExtensionContext, type KeybindingsManager as AppKeys, type Theme } from "@earendil-works/pi-coding-agent";
import {
  Editor, KeybindingsManager, TUI_KEYBINDINGS, TuiAltScreen, TuiMainScreen, stripTerminalSequences, visibleWidth,
  type Component, type EditorComponent, type EditorTheme, type OverlayHandle, type OverlayOptions, type Terminal, type TUI, type TuiInputListener,
} from "@earendil-works/pi-tui";
import type { Member, Post, State } from "../src/types.ts";
import { SwarmUI } from "../src/ui.ts";

initTheme("dark");
const keys = new KeybindingsManager(TUI_KEYBINDINGS) as AppKeys;
const theme = {
  fg: (name: string, text: string) => `\x1b[${name === "accent" ? 34 : 37}m${text}\x1b[39m`,
  bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as Theme;
const down = "\x1b[B", up = "\x1b[A", back = "\x1b", enter = "\r", tab = "\t", shiftTab = "\x1b[Z";
const plain = (lines: readonly string[]) => lines.map(line => stripTerminalSequences(line).trimEnd()).join("\n");
const report = "@verifier `internal/importer` is ready for review.\n\n- **Branch:** `swarm-importer`\n- **Tests:** passed\n";

function member(name: string, role: Member["role"] = "worker"): Member {
  return { name, role, state: "waiting", model: "google/gemini", brief: `Check the ${name} package` };
}

function fixture() {
  const members = [member("coordinator", "coordinator"), member("monitor", "monitor"), member("search"),
    member("importer"), member("verifier", "verifier")];
  members[2].progress = "done";
  members[3].progress = "review";
  members[4].state = "working";
  const posts: Post[] = [];
  const post = (from: string, text: string, ...to: string[]) => posts.push({ id: posts.length + 1, time: Date.now(), from, text, to });
  for (const m of members.slice(1)) post("coordinator", `@${m.name} ${m.brief}`, m.name);
  post("search", "@verifier ready for review", "verifier");
  post("importer", report, "verifier");
  const state: State = { id: "one", title: "search and importer packages", goal: "Add two packages and run go test", done: false, members, posts };
  return { state, post };
}

type Widget = Component & { dispose?(): void };
type Factory = (tui: TUI, theme: Theme, keys: AppKeys, done: (answer: boolean) => void) => Component;

// Exercise Pi's real focus and overlay stack, without starting a terminal or making any model calls.
function harness(mode = "tui", Screen: typeof TuiMainScreen | typeof TuiAltScreen = TuiMainScreen) {
  const { state, post } = fixture();
  const terminal = { columns: 125, rows: 33, hideCursor() {} };
  const tui = new Screen(terminal as Terminal);
  const editor = new CustomEditor(tui, {} as EditorTheme, keys);
  const log = { renders: 0, overlays: 0, pending: 0, answered: 0, unmounted: 0 };
  const messages: string[] = [], direct: string[][] = [];
  const transcript = ["Assistant: private report", "Tool: read internal/importer"];
  const source = {
    current: state as State | undefined,
    live: true,
    connected: () => source.live,
    state: () => source.current,
    transcript: (name: string) => [`Conversation with ${name}`, ...transcript],
    pending: () => log.pending,
    answer: async () => {
      assert.equal(tui.hasOverlay(), false);
      log.answered++;
    },
    direct: (name: string, text: string) => { direct.push([name, text]); },
  };
  let widget: Widget | undefined;
  let listener: TuiInputListener | undefined;
  let board: Component | undefined;
  tui.requestRender = () => { log.renders++; };
  tui.setFocus(editor);
  let prompt: EditorComponent = editor;
  let editorFactory: ((tui: TUI, theme: EditorTheme) => EditorComponent) | undefined;
  const setEditorComponent = (factory?: typeof editorFactory) => {
    editorFactory = factory;
    prompt = factory?.(tui, {} as EditorTheme) ?? editor;
    tui.setFocus(prompt);
  };
  const ui = {
    getEditorText: () => prompt.getText(),
    getEditorComponent: () => editorFactory,
    notify: (message: string) => messages.push(message),
    onTerminalInput: (handler: TuiInputListener) => {
      assert.equal(listener, undefined);
      listener = handler;
      return () => { listener = undefined; log.unmounted++; };
    },
    setWidget(_key: string, factory?: (tui: TUI, theme: Theme) => Widget, options?: { placement: string }) {
      if (factory) assert.equal(options?.placement, "belowEditor");
      widget?.dispose?.();
      widget = factory?.(tui, theme);
    },
    custom(factory: Factory, options: { overlay: boolean; overlayOptions: OverlayOptions }) {
      assert.ok(options.overlay);
      assert.equal(options.overlayOptions.width, "100%");
      return new Promise<boolean>(resolve => {
        let handle: OverlayHandle | undefined;
        let closed = false;
        const component = factory(tui, theme, keys, answer => {
          handle?.hide();
          closed = true;
          resolve(answer);
        });
        if (closed) return;
        board = component;
        handle = tui.showOverlay(component, options.overlayOptions);
        log.overlays++;
      });
    },
  };
  const swarm = new SwarmUI({ mode, hasUI: mode === "tui" || mode === "rpc", ui } as unknown as ExtensionContext, source);
  const frame = () => board!.render(terminal.columns);
  const text = () => plain(frame());
  const key = (...inputs: string[]) => { for (const input of inputs) board!.handleInput!(input); };
  const raw = (input: string) => listener?.(input)?.consume;
  const tray = () => plain(widget?.render(terminal.columns) ?? []);
  return { state, source, post, swarm, messages, direct, transcript, log, tui, editor, setEditorComponent, terminal, text, frame, key, raw, tray };
}

test("live board follows the CLI's stacked layout, Pi Markdown, status and progress", async () => {
  const h = harness();
  h.swarm.update();
  const closed = h.swarm.open();
  const initial = h.text();
  assert.match(initial, /🐝 Swarm board "search and importer packages" · 6 posts · \[follow: on\]/);
  assert.match(initial, /Overview · 1 of 3 tasks done\nGoal: Add two packages/);
  assert.match(initial, /Roster · 5 members, 4 waiting · all on google\/gemini[\s\S]*🐝 verifier +● working/);
  assert.match(initial, /Posts · 6 total[\s\S]*> #6 +\d\d:\d\d importer +@verifier/);
  assert.match(initial, /Message · #6 importer · \d\d:\d\d:\d\d · lines 1–/);
  assert.match(initial, /Branch: swarm-importer/);
  assert.doesNotMatch(initial, /Plain text|private report/);
  assert.match(initial, /Post 6\/6 .*just now[\s\S]*tab switch pane · enter hide message/);
  const before = h.log.renders;
  h.state.title = "new name";
  Object.assign(h.state.members[4], { state: "paused", error: "quota exceeded", model: "another/model" });
  h.post("verifier", "Need a new model");
  h.swarm.update();
  assert.ok(h.log.renders > before);
  assert.match(h.text(), /"new name" · 7 posts[\s\S]*1 blocked[\s\S]*paused .*another\/model[\s\S]*> #7/);
  h.key("q");
  await closed;
  assert.equal(h.tui.getFocusedComponent(), h.editor);
  h.swarm.dispose();
});

test("filter includes expanded recipients, preserves a paused selection, and never implicitly follows", async () => {
  const h = harness();
  const closed = h.swarm.open();
  h.key(up, "p");
  assert.match(h.text(), /follow: off[\s\S]*Posts · @search · 2 of 6[\s\S]*#2[\s\S]*> #5/);
  h.key("g");
  h.post("importer", "@all check this", "search", "verifier");
  h.swarm.update();
  assert.match(h.text(), /@search · 3 of 7[\s\S]*> #2[\s\S]*@all check this/);
  h.key(back);
  assert.match(h.text(), /Posts · 7 total[\s\S]*> #5/);
  h.key("j", "p", "p");
  assert.match(h.text(), /> #6/);
  h.key("f");
  assert.match(h.text(), /follow: on[\s\S]*> #7/);
  h.key("f", "k", "G");
  h.post("verifier", "newest");
  h.swarm.update();
  assert.match(h.text(), /follow: off[\s\S]*> #7/);
  h.key("f", shiftTab, "G", "p");
  assert.match(h.text(), /Posts · @verifier[\s\S]*> #8/);
  h.key(back, back);
  await closed;
});

test("message visibility, expansion, zoom, line scrolling and bracket stepping", async () => {
  const h = harness();
  h.post("search", Array.from({ length: 100 }, (_, i) => `row ${i}`).join("\n\n"));
  const closed = h.swarm.open();
  h.key(enter, " ");
  assert.doesNotMatch(h.text(), /Message ·/);
  assert.match(h.text(), /\n    row 0\n[\s\S]*row 1[\s\S]*space collapse/);
  h.key(" ", tab, "z");
  assert.match(h.text(), /Roster ·/);
  assert.doesNotMatch(h.text(), /Posts ·/);
  h.key(back, tab, enter, tab, "z", down);
  assert.match(h.text(), /Message · #7.*lines 2–/);
  assert.doesNotMatch(h.text(), /Roster ·|Posts ·/);
  h.key("G");
  assert.match(h.text(), /row 99/);
  h.key("g", "j", "j", "k");
  assert.match(h.text(), /lines 2–/);
  h.key("[");
  assert.match(h.text(), /Message · #6.*lines 1–/);
  h.key("]", back);
  assert.match(h.text(), /Roster ·[\s\S]*Message · #7/);
  h.key(back, back);
  await closed;
});

test("Enter opens and returns from the actual message in short and zoomed layouts, including resize", async () => {
  const h = harness();
  h.terminal.columns = 80;
  h.terminal.rows = 12;
  const closed = h.swarm.open();
  assert.doesNotMatch(h.text(), /Message ·/);
  h.key(enter);
  assert.match(h.text(), /Message · #6[\s\S]*Branch: swarm-importer/);
  h.key(enter);
  assert.match(h.text(), /Posts · 6 total[\s\S]*> #6/);
  h.key(tab);
  assert.match(h.text(), /Message · #6/);
  h.key(back);
  h.terminal.rows = 24;
  assert.match(h.text(), /Posts ·[\s\S]*Message · #6/);
  h.key(enter);
  assert.doesNotMatch(h.text(), /Message ·/);
  h.terminal.columns = 120;
  h.terminal.rows = 13;
  assert.match(h.text(), /enter show message/);
  h.key(enter);
  assert.match(h.text(), /Message · #6[\s\S]*enter back to posts/);
  h.terminal.rows = 24;
  assert.match(h.text(), /Posts ·[\s\S]*Message · #6/);
  h.key(back, "z", enter);
  assert.match(h.text(), /Message · #6/);
  assert.doesNotMatch(h.text(), /Posts ·/);
  h.key(enter);
  assert.match(h.text(), /Posts · 6 total/);
  h.key("q");
  await closed;
});

test("Space reserves visible continuation lines in short feeds across layout changes", async () => {
  const h = harness();
  h.terminal.columns = 80;
  h.terminal.rows = 14;
  h.post("search", "first line\nsecond line\nthird line");
  const closed = h.swarm.open();
  h.key(" ");
  for (const rows of [14, 13, 7, 12, 15, 18, 30, 14]) {
    h.terminal.rows = rows;
    assert.equal(h.frame().length, rows);
    assert.match(h.text(), /> #7.*\n    first line\n    second line/);
    if (rows >= 14) assert.match(h.text(), /Message · #7/);
  }
  h.key(" ");
  assert.match(h.text(), /> #7.*first line second line/);
  assert.doesNotMatch(h.text(), /\n    second line/);
  h.key("q");
  await closed;
});

test("o opens the selected author; private draft, transcript, and Esc stay local to the same view", async () => {
  const h = harness();
  const closed = h.swarm.open();
  h.key("k", "p", tab, "z");
  const before = h.text();
  h.key("o");
  assert.match(h.text(), /@search[\s\S]*Assistant: private report/);
  h.key("m", "q", "!", back);
  assert.deepEqual(h.direct, []);
  h.key(enter, "\x1b[200~send \x1b[31mthis\x1b[0m\x1b[201~");
  assert.match(h.text(), /Private to @search[\s\S]*send this/);
  assert.doesNotMatch(h.frame().join(""), /\x1b\[31m/);
  h.key(enter);
  assert.deepEqual(h.direct, [["search", "send this"]]);
  h.key(back);
  assert.equal(h.text(), before);
  assert.equal(h.state.posts.length, 6);
  h.key("q");
  await closed;
});

test("a live transcript scrolls to new output without moving the post under it", async () => {
  const h = harness();
  const closed = h.swarm.open();
  h.key("o");
  assert.match(h.text(), /Conversation with importer/);
  h.transcript.push(...Array.from({ length: 60 }, (_, i) => `private step ${i}`));
  h.post("verifier", "new report");
  h.swarm.update();
  assert.match(h.text(), /private step 59/);
  h.key(back);
  assert.match(h.text(), /follow: off[\s\S]*> #6[\s\S]*Post 6\/7/);
  assert.doesNotMatch(h.text(), /private step/);
  h.key("f");
  assert.match(h.text(), /> #7/);
  h.key("q");
  await closed;
});

test("agents list, inline details, transcript navigation, failed sends and a worker killed mid-draft", async () => {
  const h = harness();
  const importer = h.state.members[3];
  Object.assign(importer, { role: "worker", group: "pool", forkFrom: "first", isolated: true, readOnly: true, error: "quota" });
  h.transcript.push(...Array.from({ length: 50 }, (_, i) => `step ${i}`));
  const closed = h.swarm.open("agents");
  h.key(enter);
  assert.match(h.text(), /> 🐝 importer[\s\S]*@pool · isolated · read only · fork of @first[\s\S]*quota/);
  h.key(enter, "o");
  assert.match(h.text(), /step 49/);
  h.key("g");
  assert.match(h.text(), /Conversation with importer/);
  h.key("G");
  h.source.direct = () => { throw new Error("not delivered"); };
  h.key("m", "retry", enter);
  assert.match(h.text(), /not delivered[\s\S]*retry/);
  importer.state = "killed";
  h.swarm.update();
  h.key(enter);
  assert.match(h.text(), /no longer receive/);
  h.key(back, "m");
  assert.doesNotMatch(h.text(), /Private to/);
  h.key(back, "g", "o", "m");
  assert.match(h.text(), /@coordinator/);
  assert.doesNotMatch(h.text(), /Private to|private report/);
  h.key("q");
  await closed;
});

test("long roster and feed window around selection, showing at most six overview threads", async () => {
  const h = harness();
  for (let n = 1; n <= 24; n++) {
    h.state.members.push(member(`worker-${n}`));
    h.post(`worker-${n}`, `result ${n}`);
  }
  h.terminal.rows = 35;
  h.terminal.columns = 80;
  const closed = h.swarm.open();
  assert.match(h.text(), /esc +q/);
  assert.equal(h.text().split("Roster ·")[0].match(/Check the/g)?.length, 6);
  assert.match(h.text(), /> #30/);
  h.key("g", shiftTab, "G");
  assert.match(h.text(), /> 🐝 worker-24[\s\S]*> #1 [\s\S]*Member 29\/29/);
  h.terminal.rows = 24;
  h.key("g");
  assert.match(h.text(), /> 🐝 coordinator/);
  assert.doesNotMatch(h.text(), /Overview|worker-24/);
  h.key("q");
  await closed;
});

test("narrow, short and resizable terminals: hostile fields never inject terminal commands or overflow", async () => {
  const h = harness("tui", TuiAltScreen);
  const hostile = "👩‍💻東京e\u0301\r\n\x1b]52;c;secret\x07\x1b[2J\u009b31m\u202e";
  Object.assign(h.state, { title: hostile, goal: hostile });
  Object.assign(h.state.members[3], { model: hostile, brief: hostile, progress: hostile, owner: hostile, channels: [hostile] });
  h.state.channels = [{ name: hostile, topic: hostile, creator: hostile }];
  h.transcript.push(hostile);
  h.post("importer", `# ${hostile}\n\n${hostile.repeat(8)}`);
  h.state.posts.at(-1)!.channel = hostile;
  h.swarm.update();
  const closed = h.swarm.open();
  for (const rows of [2, 8, 14, 24, 28, 35, 60]) {
    h.terminal.rows = rows;
    for (const columns of [1, 3, 12, 32, 60, 128]) {
      h.terminal.columns = columns;
      for (const key of [" ", " ", "o", back]) {
        h.key(key);
        const frame = h.frame();
        assert.equal(frame.length, rows);
        for (const line of frame) {
          assert.ok(visibleWidth(line) <= columns, `${columns}: ${line}`);
          assert.doesNotMatch(line, /\x1b\]52|\x1b\[2J|[\n\r\u009b\u202e]/);
        }
        assert.doesNotMatch(h.tray(), /secret|[\r\u009b\u202e]/);
      }
    }
  }
  h.state.posts.length = 0;
  h.swarm.update();
  h.key("g", "G", "o", "p", tab, "[");
  assert.match(h.text(), /No posts yet[\s\S]*No post selected/);
  h.key("q");
  await closed;
  h.swarm.dispose();
});

test("tray follows workers, guards dismissal during coordinator turns, and revives on a post but not a progress edit", () => {
  const h = harness();
  for (const m of h.state.members) m.state = "working";
  h.swarm.update();
  h.swarm.dismiss();
  assert.match(h.tray(), /● Swarm\(search and importer packages\).*importer: .*6 posts · alt\+s board/);
  assert.doesNotMatch(h.tray(), /alt\+x|Worker \(coordinator\)/);
  assert.match(h.tray(), /↓ 2 more/);
  h.state.members[0].state = "waiting";
  h.swarm.update();
  assert.match(h.tray(), /alt\+x dismiss/);
  h.terminal.columns = 36;
  assert.match(h.tray(), /● @search/);
  h.terminal.rows = 8;
  assert.equal(h.tray().split("\n").length, 1);
  h.terminal.columns = 125;
  h.swarm.dismiss();
  h.state.members[4].progress = "review";
  h.swarm.update();
  assert.equal(h.tray(), "");
  assert.equal(h.raw(down), undefined);
  h.post("coordinator", "Finished");
  h.state.done = true;
  h.swarm.update();
  assert.match(h.tray(), /Done.*Finished/);
  assert.equal(h.raw(down), true);
  assert.match(h.tray(), /^> ● Done/);
  h.swarm.dispose();
  h.swarm.dispose();
  assert.equal(h.log.unmounted, 2);
});

test("completed swarm tray opens parked workers, accepts DMs, and revives on new work without a post", async () => {
  const h = harness("tui", TuiAltScreen);
  h.state.members[4].state = "waiting";
  h.state.done = true;
  h.swarm.update();
  assert.equal(h.tray().split("\n").length, 1);
  h.editor.setText("draft");
  assert.equal(h.raw(down), undefined);
  h.editor.setText("");
  for (const shortcut of ["\x0b", "\x1bj", "\x1bs", "\x1bx", "\x1b[1;5B"]) {
    assert.equal(h.raw(down), true);
    assert.equal(h.raw(shortcut), undefined);
    assert.equal(h.raw(enter), undefined);
  }
  h.raw(down);
  assert.match(h.tray(), /^> ● Done[\s\S]*Worker \(search\).*waiting/);
  h.raw(down);
  assert.equal(h.raw(enter), true);
  assert.match(h.text(), /Conversation with search[\s\S]*m message privately/);
  h.key("m", "again", enter);
  assert.deepEqual(h.direct, [["search", "again"]]);
  h.key("q");
  await Promise.resolve();
  h.swarm.dismiss();
  assert.equal(h.tray(), "");
  h.state.members[2].state = "working";
  h.swarm.update();
  assert.match(h.tray(), /Worker \(search\).*working/);
  h.swarm.dismiss();
  h.log.pending++;
  h.swarm.update();
  assert.match(h.tray(), /1 waiting · alt\+j answer/);
  h.swarm.dismiss();
  h.state.done = false;
  h.swarm.update();
  assert.match(h.tray(), /● Swarm/);
  h.swarm.dispose();
});

test("passive and stopped snapshots expose public history only, including disconnect during a draft", async () => {
  for (const stopped of [true, false]) {
    const h = harness();
    h.state.done = true;
    h.swarm.update();
    const open = h.swarm.open();
    h.key("o", "m", "secret");
    assert.match(h.text(), /Private to @importer/);
    h.state.stopped = stopped;
    h.source.live = stopped; // stopped overrides even an erroneously live source
    h.log.pending = 1;
    h.source.transcript = () => { throw new Error("private data accessed"); };
    h.swarm.update();
    h.key(enter, "m", "\x1bj", enter);
    assert.match(h.text(), /Public posts[\s\S]*importer/);
    assert.doesNotMatch(h.text(), /secret|private|Private|answer|Transcript unavailable/);
    assert.deepEqual(h.direct, []);
    assert.equal(h.log.answered, 0);
    h.key(back);
    assert.match(h.text(), stopped ? /Stopped/ : /Read-only/);
    h.key("q");
    await open;
    assert.match(h.tray(), stopped ? /Stopped/ : /Read-only/);
    assert.doesNotMatch(h.tray(), /answer|Worker/);
    assert.equal(h.raw(down), undefined);
    assert.equal(h.raw(enter), undefined);
    h.swarm.dispose();
  }
});

test("overview counts [done] task updates, roster details and posts identify ownership, waits, workspaces and channels", async () => {
  const h = harness();
  h.state.channels = [{ name: "build", creator: "search", topic: "CI jobs" }, { name: "old", creator: "coordinator", archived: true }];
  h.state.members[2].progress = "[done] verified";
  Object.assign(h.state.members[3], { owner: "search", channels: ["build"], workspace: "branch",
    wait: { since: 0, mentions_only: false }, progress: undefined });
  h.post("importer", "@search [done] passed", "search");
  h.state.posts.at(-1)!.channel = "build";
  h.swarm.update();
  assert.match(h.tray(), /importer #build: @search/);
  const open = h.swarm.open();
  assert.match(h.text(), /2 of 3 tasks done/);
  assert.match(h.text(), /Posts · 7 total · #build · #old \(archived\)/);
  assert.match(h.text(), /Message · #7 importer #build/);
  h.key("o");
  assert.match(h.text(), /owner @search · workspace branch · #build · wait: any relevant post since #0/);
  h.key(back, shiftTab, "g", "o");
  assert.match(h.text(), /#build · @search · CI jobs/);
  h.key("q");
  await open;
  h.swarm.dispose();
});

test("80-column tray keeps a meaningful coordinator preview before optional shortcuts", () => {
  const h = harness();
  h.terminal.columns = 80;
  h.post("coordinator", "Review changes to the importer before merging");
  h.swarm.update();
  const row = () => h.tray().split("\n")[0];
  assert.match(row(), /Swarm\(search .*coordinator: Review changes.*7 posts · alt\+s board/);
  assert.doesNotMatch(row(), /alt\+x/);
  assert.ok(visibleWidth(row()) <= 80);
  h.log.pending = 2;
  h.state.title = "東京".repeat(20);
  h.swarm.update();
  assert.match(row(), /coordinator: Review .*7 posts · 2 waiting · alt\+j answer/);
  assert.ok(visibleWidth(row()) <= 80);
  h.log.pending = 0;
  h.terminal.columns = 125;
  assert.match(row(), /coordinator: Review changes.*alt\+s board · alt\+x dismiss/);
  h.swarm.dispose();
});

test("Down/Enter only owns visible tray rows from a safe empty Pi editor", async () => {
  const h = harness();
  assert.equal(h.raw(down), undefined);
  h.swarm.update();
  assert.equal(h.raw(enter), undefined);
  h.editor.setText("keep my draft");
  assert.equal(h.raw(down), undefined);
  h.editor.setText("");
  h.setEditorComponent(() => h.editor);
  assert.equal(h.raw(down), undefined);
  h.setEditorComponent();
  h.editor.isShowingAutocomplete = () => true;
  assert.equal(h.raw(down), undefined);
  h.editor.isShowingAutocomplete = () => false;
  const modal = { render: () => ["Confirm?"], invalidate() {} };
  h.tui.setFocus(modal);
  assert.equal(h.raw(down), undefined);
  h.tui.setFocus(h.editor);
  const overlay = h.tui.showOverlay(modal);
  assert.equal(h.raw(down), undefined);
  overlay.hide();
  assert.equal(h.raw(down), true);
  assert.match(h.tray(), /^> ● Swarm/);
  assert.equal(h.raw(up), true);
  assert.equal(h.raw(enter), undefined);
  h.raw(down);
  assert.equal(h.raw("x"), undefined);
  assert.equal(h.raw(enter), undefined);
  h.raw(down);
  assert.equal(h.raw(enter), true);
  assert.match(h.text(), /Swarm board/);
  assert.equal(h.raw(down), undefined);
  await h.swarm.open();
  assert.equal(h.log.overlays, 1);
  h.key("q");
  await Promise.resolve();
  h.raw(down);
  h.raw(down);
  assert.match(h.tray(), /> ● Agent\(worker: Swarm Worker \(verifier\)/);
  h.raw(enter);
  assert.match(h.text(), /Conversation with verifier/);
  h.swarm.dispose();
  assert.equal(h.tui.hasOverlay(), false);
  assert.equal(h.raw(down), undefined);
  assert.equal(h.log.unmounted, 1);
});

test("explicit open accepts a replacement Editor but the tray and dialogs retain their input", async () => {
  const h = harness();
  h.setEditorComponent((tui, theme) => new Editor(tui, theme));
  const replacement = h.tui.getFocusedComponent();
  h.swarm.update();
  assert.equal(h.raw(down), undefined);
  assert.equal(h.raw(enter), undefined);
  const closed = h.swarm.open();
  assert.deepEqual(h.messages, []);
  assert.match(h.text(), /Swarm board/);
  h.key("q");
  await closed;
  assert.equal(h.tui.getFocusedComponent(), replacement);
  const modal = { render: () => ["Allow?"], invalidate() {}, handleInput() {} };
  h.tui.setFocus(modal);
  await h.swarm.open();
  assert.equal(h.log.overlays, 1);
  assert.match(h.messages[0], /Close the current dialog/);
  assert.equal(h.tui.getFocusedComponent(), modal);
  assert.equal(h.raw(down), undefined);
  h.swarm.dispose();
});

test("approval handoff closes the board first; unrelated dialogs and replacement sessions keep input", async () => {
  const h = harness();
  h.log.pending = 2;
  h.swarm.update();
  const closed = h.swarm.open();
  assert.match(h.text(), /2 requests waiting · alt\+j/);
  const modal = { render: () => ["Confirm?"], invalidate() {} };
  h.tui.setFocus(modal);
  assert.equal(h.text(), "");
  assert.equal(h.raw(enter), undefined);
  h.tui.setFocus(h.editor);
  h.key("\x1bj");
  await closed;
  assert.equal(h.log.answered, 1);
  h.tui.setFocus(modal);
  await h.swarm.open();
  assert.equal(h.log.overlays, 1);
  h.tui.setFocus(h.editor);
  const interrupted = h.swarm.open();
  h.source.current = undefined;
  h.swarm.update();
  await interrupted;
  assert.equal(h.tui.hasOverlay(), false);
  assert.equal(h.tray(), "");
  assert.equal(h.log.answered, 1);
  h.swarm.dispose();
  await h.swarm.open();
  assert.equal(h.log.overlays, 2);
});

test("RPC gets only a sanitized public snapshot; noninteractive modes install nothing", async () => {
  for (const mode of ["rpc", "print", "json"]) {
    const h = harness(mode);
    h.post("search", "\x1b[31mpublic result\x1b[0m" + "a".repeat(600));
    h.swarm.update();
    await h.swarm.open();
    await h.swarm.open("agents");
    assert.equal(h.tray(), "");
    assert.equal(h.log.overlays, 0);
    if (mode === "rpc") {
      assert.match(h.messages[0], /#7 search: public result/);
      assert.doesNotMatch(h.messages[1], /public result/);
      assert.doesNotMatch(h.messages.join(""), /\x1b|private report/);
    } else assert.equal(h.messages.length, 0);
    h.swarm.dispose();
  }
});
