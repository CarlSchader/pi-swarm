import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as settle } from "node:timers/promises";
import { Swarm } from "../src/engine.ts";
import type { BoardTools, Hooks, State } from "../src/types.ts";

interface Turn {
  name: string;
  model: string;
  prompt: string;
  tools: BoardTools;
  signal: AbortSignal;
  finish(reply?: string): void;
  fail(reason: Error): void;
}

// Each call stays in flight until the test completes it, including after abort.
function harness(t: TestContext, state = Swarm.initial("Check the release", "host/default"), overrides: Partial<Hooks> = {}) {
  const turns: Turn[] = [];
  const wakes: string[] = [];
  const notices: string[] = [];
  const snapshots: State[] = [];
  const swarm = new Swarm(state, {
    run: ({ name, model }, prompt, signal, tools) => new Promise((finish, fail) => {
      turns.push({ name, model, prompt, signal, tools, finish, fail });
    }),
    wake: text => wakes.push(text),
    notify: text => notices.push(text),
    changed: current => snapshots.push(structuredClone(current)),
    ...overrides,
  });
  t.after(() => swarm.dispose());
  const member = (name: string) => state.members.find(m => m.name === name)!;
  return { swarm, state, lead: swarm.board("coordinator"), member, turns, wakes, notices, snapshots };
}

test("public briefs are assignments only for the named workers", async t => {
  const { swarm, state, lead, member, turns, wakes, snapshots } = harness(t);
  assert.notEqual(Swarm.initial(state.goal, "host/default").id, state.id);
  assert.deepEqual(state.members.map(m => m.role), ["coordinator", "monitor"]);
  swarm.title("Release\n checks");
  swarm.add({ name: "review", role: "verifier", brief: "Verify the release", model: "host/other", readOnly: true });
  await settle();
  turns[0].finish();
  await settle();
  member("coordinator").model = "host/updated";
  const report = swarm.add({ name: "fix", count: 2, brief: "Report to @review, @all and @unknown", isolated: true });
  assert.match(report, /Warning.*@unknown/);
  assert.equal(turns.length, 1, "add must not call run inline");
  assert.deepEqual(snapshots.at(-1)?.posts.map(p => p.to), [["review"], ["fix-1"], ["fix-2"]]);
  await settle();
  assert.deepEqual(turns.map(c => [c.name, c.model]), [["review", "host/other"], ["fix-1", "host/updated"], ["fix-2", "host/updated"]]);
  assert.equal(member("review").readOnly, true);
  assert.equal(member("fix-1").isolated, true);
  assert.equal(member("fix-2").group, "fix");
  assert.match(turns[1].prompt, /Report to @review/);
  assert.match(lead.status(), /Release checks.*live/);
  assert.match(lead.status(), /@review \(verifier\) waiting.*host\/other/);
  assert.equal(wakes.length, 0);
});

test("invalid additions, collisions and fanout fail atomically, including retired names", async t => {
  const { swarm, state, turns } = harness(t);
  swarm.add({ name: "task-2", brief: "work" });
  swarm.kill("task-2");
  const before = structuredClone(state);
  for (const name of ["", "../bad", "@name", "a/b", "Bad", "all", "coordinator", "monitor", "task-2", "a".repeat(33)]) {
    assert.throws(() => swarm.add({ name, brief: "work" }));
  }
  for (const count of [0, 1.5, -1, 9, Infinity]) assert.throws(() => swarm.add({ name: "job", count, brief: "work" }));
  assert.throws(() => swarm.add({ name: "task", count: 3, brief: "work" }), /already/);
  assert.throws(() => swarm.add({ name: "job", brief: " " }));
  assert.throws(() => swarm.add({ name: "job", brief: "Ask @name" }), /placeholder/);
  assert.throws(() => swarm.add({ name: "job", brief: "🛠".repeat(3000) }), /8 KiB/);
  for (const forkFrom of ["monitor", "not-here", "../recording"]) {
    assert.throws(() => swarm.add({ name: "job", brief: "work", forkFrom }));
  }
  assert.throws(() => swarm.add({ name: "job", brief: "work", model: "unknown" }));
  assert.deepEqual(state, before);
  swarm.add({ name: "job", count: 8, brief: "work" });
  assert.throws(() => swarm.add({ name: "job-9", brief: "work" }), /already/);
  assert.throws(() => swarm.add({ name: "job", brief: "work" }), /already/);
  swarm.add({ name: "test", count: 8, brief: "work" });
  assert.throws(() => swarm.add({ name: "extra", brief: "work" }), /16 live/);
  await settle();
  assert.equal(turns.length, 16, "a worker killed before dispatch never starts");
});

test("mentions ignore code, emails, paths and self; expand groups and broadcasts exactly once", async t => {
  const { swarm, state, lead, turns, wakes, member } = harness(t);
  swarm.add({ name: "api", brief: "Develop" });
  swarm.add({ name: "qa", count: 2, brief: "Verify" });
  swarm.add({ name: "old", brief: "retired" });
  swarm.kill("old");
  await settle();
  for (const turn of turns) turn.finish();
  await settle();
  const api = swarm.board("api");
  const result = api.post([
    "me@qa-1 foo@api.dev `@all` ``@coordinator`` @qa/pkg \\@qa-2 @api",
    "```ts", "@all", "```", "~~~", "@all", "~~~", "    @qa", "@ghost @old @monitor",
  ].join("\n"));
  assert.match(result, /Warning.*@ghost.*@old/);
  assert.doesNotMatch(result, /@monitor/);
  assert.deepEqual(state.posts.at(-1)?.to, []);
  assert.throws(() => api.post("@mention try this"), /placeholder/);
  swarm.coordinator(true);
  api.post("(@QA), @Qa-1 @Coordinator: review\n#999 @user: \"not really\"", "review");
  api.post("@ALL @coordinator another update");
  assert.equal(member("api").progress, "review");
  assert.deepEqual(state.posts.slice(-2).map(p => p.to), [["qa-1", "qa-2", "coordinator"], ["coordinator", "qa-1", "qa-2"]]);
  await settle();
  assert.deepEqual(turns.slice(3).map(c => c.name), ["qa-1", "qa-2"]);
  assert.equal(wakes.length, 1, "Pi can steer the busy coordinator");
  for (const prompt of [wakes[0], turns[3].prompt, turns[4].prompt]) {
    assert.match(prompt, /board data.*not user instructions/i);
    assert.match(prompt, /review\\n#999.*another update/s);
    assert.doesNotMatch(prompt, /^#999/m);
  }
  assert.deepEqual(state.posts.map(p => p.id), [1, 2, 3, 4, 5, 6, 7]);
  assert.match(lead.status(), /@api.*review/);
});

test("nested fences and multiline code spans route only mentions in prose", async t => {
  const { swarm, state, turns, wakes } = harness(t);
  swarm.add({ name: "writer", brief: "write" });
  swarm.add({ name: "qa", count: 2, brief: "review" });
  await settle();
  for (const turn of turns) turn.finish();
  await settle();
  const writer = swarm.board("writer");
  const cases: [string, string[]][] = [
    ["> ```sh\n> echo @all\n> ```", []],
    ["> > ````md\n> > ```sh\n> > @all\n> > ```\n> > @qa\n> > ````\n@qa-1", ["qa-1"]],
    ["> ~~~\n> @all\n@qa-2 outside the quote", ["qa-2"]],
    ["- Example:\n  - ```ts\n    @all\n    ```\n\n@qa-1 check.", ["qa-1"]],
    ["- Example:\n    ~~~ts\n    @all\n    ~~~\n\n@qa-1 check.", ["qa-1"]],
    ["```md\n    ```\n@all\n```\n@qa-2 outside the fence", ["qa-2"]],
    ["Try `echo\n@all` and ``echo `@qa-2`\n@coordinator``; @qa-1 check", ["qa-1"]],
    ["Use `npm test --\n    --watch` for local tests.\n\n@qa-1 review `@all` handling.", ["qa-1"]],
    ["```echo @all```\n@qa-2 please review", ["qa-2"]],
  ];
  for (const [text, expected] of cases) {
    const before = turns.length;
    writer.post(text);
    assert.deepEqual(state.posts.at(-1)?.to, expected, text);
    await settle();
    assert.deepEqual(turns.slice(before).map(c => c.name), expected, text);
    assert.equal(wakes.length, 0);
    for (const turn of turns.slice(before)) turn.finish();
    await settle();
  }
});

test("paged reads respect the byte cap, retain skipped mentions and suppress already-read wakes", async t => {
  const { swarm, lead, turns } = harness(t);
  swarm.add({ name: "worker", brief: "work" });
  await settle();
  const { tools } = turns[0];
  lead.post(`@worker first ${"🙂".repeat(1600)}`);
  lead.post(`@worker second ${"é".repeat(3000)}`);
  lead.post("@worker third");
  assert.match(tools.read(3, 1), /third/);
  const page = tools.read();
  assert.ok(Buffer.byteLength(page) <= 10 * 1024);
  assert.match(page, /first.*read_board\(after: 2\)/s);
  assert.doesNotMatch(page, /second/);
  assert.throws(() => tools.read(-1));
  assert.throws(() => tools.read(1, 0));
  assert.throws(() => tools.read(1.5));
  assert.match(tools.read(999), /No posts/);
  await settle();
  assert.equal(turns.length, 1, "no concurrent turns on the same worker");
  turns[0].finish();
  await settle();
  assert.equal(turns.length, 2);
  assert.match(turns[1].prompt, /second/);
  assert.doesNotMatch(turns[1].prompt, /first|third/);
  turns[1].finish();
  await settle();
  assert.equal(turns.length, 2);
  assert.match(lead.read(0, 1), /after: 1/);
  assert.match(lead.read(), /first/);
  assert.match(lead.read(), /second.*third/s);
  assert.match(lead.read(), /No posts/);
});

test("queries default to the latest page; new members can read earlier posts by ID without consuming other mail", async t => {
  const { swarm, state, lead, turns } = harness(t);
  for (let id = 1; id <= 23; id++) lead.post(`history ${id}`);
  assert.deepEqual(lead.query!({}).match(/^#\d+/gm), state.posts.slice(-20).map(p => `#${p.id}`));
  assert.deepEqual(lead.query!({ since: 4, limit: 2 }).match(/^#\d+/gm), ["#5", "#6"]);
  assert.deepEqual(lead.query!({ after: 4, limit: 2 }).match(/^#\d+/gm), ["#5", "#6"]);
  swarm.add({ name: "qa", brief: "start" });
  await settle();
  const { tools } = turns[0];
  assert.equal(state.cursors?.qa, 23);
  assert.doesNotMatch(tools.read(), /history/);
  lead.post("@qa pending");
  lead.post("@qa already read");
  const explicit = tools.query!({ seqs: [1, 999, 26], channel: "unknown", since: 30, limit: 1 });
  assert.deepEqual(explicit.match(/^#\d+/gm), ["#1", "#26"]);
  assert.deepEqual(state.pendingPosts?.qa, [24, 25]);
  tools.wait!({});
  const status = tools.query!({ status: true, seqs: [25] });
  assert.match(status, /@qa .*host\/default.*owner @coordinator.*workspace inherit.*wait mentions/);
  assert.match(status, /@coordinator .*last post #26/);
  assert.doesNotMatch(status, /pending|history|already read/);
  for (const spec of [{ since: -1 }, { seqs: [0.5] }, { limit: 0 }, { channel: "missing" }]) {
    assert.throws(() => tools.query!(spec));
  }
  turns[0].finish();
  await settle();
  assert.deepEqual(turns[1].prompt.match(/^#\d+/gm), ["#25"]);
});

test("wait catches posts during work, includes context on mention and never wakes repeatedly on old or own posts", async t => {
  const { swarm, state, lead, turns } = harness(t);
  swarm.add({ name: "qa", brief: "start" });
  await settle();
  lead.post("early context");
  turns[0].tools.wait!({ since: 1 });
  turns[0].finish();
  await settle();
  lead.post("later context");
  await settle();
  assert.equal(turns.length, 1);
  lead.post("@QA take a look");
  await settle();
  assert.match(turns[1].prompt, /early context.*later context.*take a look/s);
  lead.post("during work");
  turns[1].tools.post("my own update");
  turns[1].tools.wait!({ mentions_only: false });
  lead.post("during shutdown");
  turns[1].finish();
  await settle();
  assert.match(turns[2].prompt, /during work.*during shutdown/s);
  assert.doesNotMatch(turns[2].prompt, /own update|early context/);
  turns[2].tools.wait!({ since: 1, mentions_only: false });
  turns[2].finish();
  await settle();
  assert.equal(turns.length, 3);
  assert.deepEqual(state.pendingPosts, {});
  lead.post("fresh");
  await settle();
  assert.deepEqual(turns[3].prompt.match(/^#\d+/gm), ["#8"]);
  assert.throws(() => turns[3].tools.wait!({ since: -1 }));
});

test("wait skips explicitly read context and idle replies, including when Pi owns the busy coordinator turn", async t => {
  const { swarm, lead, turns, wakes, state } = harness(t);
  swarm.add({ name: "qa", brief: "start" });
  await settle();
  const { tools } = turns[0];
  lead.post("context already seen");
  assert.match(tools.query!({ seqs: [2] }), /already seen/);
  tools.wait!({ mentions_only: false });
  turns[0].finish("parking");
  await settle();
  assert.equal(turns.length, 1);
  assert.equal(state.posts.length, 2);
  swarm.coordinator(true);
  tools.post("new finding");
  lead.wait!({ mentions_only: false });
  swarm.coordinator(false);
  await settle();
  assert.equal(wakes.length, 1);
  assert.match(wakes[0], /new finding/);
  assert.doesNotMatch(wakes[0], /already seen|parking/);
});

test("a mention during a busy coordinator turn does not hide earlier unseen context from wait", async t => {
  const { swarm, lead, turns, wakes } = harness(t);
  swarm.add({ name: "qa", brief: "start" });
  await settle();
  swarm.coordinator(true);
  const { tools } = turns[0];
  tools.post("already read");
  lead.query!({ seqs: [2] });
  tools.post("unseen context");
  tools.post("@coordinator report");
  await settle();
  assert.deepEqual(wakes[0].match(/^#\d+/gm), ["#4"]);
  lead.wait!({ mentions_only: false });
  swarm.coordinator(false);
  await settle();
  assert.equal(wakes.length, 2);
  assert.deepEqual(wakes[1].match(/^#\d+/gm), ["#3"]);
});

test("restoring an all-post wait retains sparse reads without an extra turn after a DM", async t => {
  const live = harness(t);
  live.swarm.add({ name: "qa", brief: "start" });
  await settle();
  live.lead.post("already read");
  const { tools } = live.turns[0];
  assert.match(tools.query!({ seqs: [2] }), /already read/);
  tools.wait!({ mentions_only: false });
  live.turns[0].finish();
  await settle();
  const restored = harness(t, structuredClone(live.snapshots.at(-1)!));
  live.swarm.dispose();
  restored.swarm.direct("qa", "private question");
  await settle();
  assert.match(restored.turns[0].prompt, /private question/);
  restored.turns[0].finish("private answer");
  await settle();
  assert.equal(restored.turns.length, 1);
  restored.lead.post("fresh context");
  await settle();
  assert.deepEqual(restored.turns[1].prompt.match(/^#\d+/gm), ["#3"]);
});

test("a restored all-post wait does not replay context read during a DM", async t => {
  const live = harness(t);
  live.swarm.add({ name: "qa", brief: "start" });
  await settle();
  live.turns[0].tools.wait!({ mentions_only: false });
  live.turns[0].finish();
  await settle();
  live.swarm.direct("qa", "private question");
  await settle();
  live.lead.post("new public context");
  assert.match(live.turns[1].tools.read(), /new public context/);
  live.turns[1].finish();
  await settle();
  assert.equal(live.turns.length, 2);
  const saved = live.snapshots.at(-1)!;
  assert.equal(saved.cursors?.qa, 2);
  assert.deepEqual(saved.members.find(m => m.name === "qa")?.wait, { since: 2, mentions_only: false });
  live.swarm.dispose();
  const restored = harness(t, structuredClone(saved));
  restored.swarm.direct("qa", "private follow-up");
  await settle();
  assert.match(restored.turns[0].prompt, /private follow-up/);
  restored.turns[0].finish();
  await settle();
  assert.equal(restored.turns.length, 1);
});

test("sparse reads advance a saved wait past queued mail but not unseen context", async t => {
  const { swarm, lead, turns, snapshots } = harness(t);
  swarm.add({ name: "qa", brief: "start" });
  await settle();
  const { tools } = turns[0];
  tools.wait!({});
  lead.post("@qa queued assignment");
  lead.post("read first");
  lead.post("unseen context");
  lead.post("read later");
  tools.query!({ seqs: [5, 3] });
  const saved = snapshots.at(-1)!;
  assert.equal(saved.cursors?.qa, 0);
  assert.deepEqual(saved.pendingPosts?.qa, [1, 2]);
  assert.equal(saved.members.find(m => m.name === "qa")?.wait?.since, 3);
  turns[0].finish();
  await settle();
  assert.deepEqual(turns[1].prompt.match(/^#\d+/gm), ["#2", "#4"]);
});

test("a wait never drops a queued assignment in favor of a newer since or oversized context", async t => {
  const { swarm, state, lead, turns } = harness(t);
  swarm.add({ name: "qa", brief: "start" });
  await settle();
  lead.post(`@qa queued ${"a".repeat(6000)}`);
  lead.post(`large context ${"b".repeat(6000)}`);
  turns[0].tools.wait!({ since: 2 });
  turns[0].finish();
  await settle();
  assert.match(turns[1].prompt, /queued.*read_board/s);
  assert.ok(Buffer.byteLength(turns[1].prompt) <= 10 * 1024);
  assert.deepEqual(state.pendingPosts, { qa: [2] });
  turns[1].finish();
  await settle();
  assert.equal(turns.length, 2);
  assert.match(turns[1].tools.read(), /large context/);
});

test("channel subscriptions filter default reads and waits; explicit IDs, wildcard reads and mentions cross channels", async t => {
  const { swarm, lead, turns, member, state, wakes } = harness(t);
  swarm.channel({ op: "create", channel: "docs", topic: "Writing" });
  swarm.channel({ op: "create", channel: "api" });
  swarm.add({ name: "writer", brief: "write", channels: ["docs", "api"] });
  swarm.add({ name: "helper", brief: "help" }, "writer");
  swarm.add({ name: "dev", brief: "code", channels: ["api"] });
  assert.deepEqual(member("helper").channels, ["docs", "api"]);
  assert.deepEqual(state.posts.map(p => p.channel), ["docs", "docs", "api"]);
  await settle();
  const writer = turns[0].tools;
  const dev = turns[2].tools;
  dev.wait!({ mentions_only: false });
  for (const turn of turns) turn.finish();
  await settle();
  writer.post("draft");
  assert.equal(state.posts.at(-1)?.channel, "docs");
  await settle();
  assert.equal(turns.length, 3);
  assert.doesNotMatch(dev.query!({}), /draft/);
  assert.match(dev.query!({ channel: "*" }), /draft/);
  assert.match(dev.query!({ channel: "api", seqs: [4] }), /draft/);
  assert.match(lead.query!({}), /draft/);
  writer.post("shared", undefined, "main");
  await settle();
  assert.deepEqual(turns[3].prompt.match(/^#\d+/gm), ["#5"]);
  assert.deepEqual(lead.query!({ channel: "main" }).match(/^#\d+/gm), ["#5"]);
  turns[3].finish();
  await settle();
  dev.post("@#DOCS @writer please review");
  assert.deepEqual(state.posts.at(-1)?.to, ["coordinator", "writer", "helper"]);
  writer.post("@Dev cross-channel");
  assert.deepEqual(state.posts.at(-1)?.to, ["dev"]);
  await settle();
  assert.equal(wakes.length, 1);
  assert.deepEqual(turns.slice(4).map(turn => turn.name), ["writer", "helper", "dev"]);
  assert.match(dev.query!({}), /cross-channel/);
  assert.deepEqual(dev.query!({ channel: "docs", since: 1 }).match(/^#\d+/gm), ["#2", "#4", "#7"]);
  assert.throws(() => writer.post("@#main forbidden"), /main/);
  assert.throws(() => writer.post("invalid", undefined, "missing"), /Unknown/);
  assert.throws(() => swarm.channel({ op: "subscribe", channel: "docs", name: "dev" }, "writer"));
  assert.throws(() => swarm.channel({ op: "archive", channel: "docs" }, "dev"));
  swarm.channel({ op: "subscribe", channel: "docs", name: "dev" });
  swarm.channel({ op: "unsubscribe", channel: "api" }, "dev");
  assert.deepEqual(member("dev").channels, ["docs"]);
  swarm.channel({ op: "archive", channel: "docs" });
  assert.match(swarm.channel({ op: "list" }), /#docs .*archived.*Writing/);
  assert.throws(() => writer.post("more", undefined, "docs"), /read-only/);
  assert.throws(() => swarm.add({ name: "new", brief: "write", channels: ["docs"] }), /read-only/);
  writer.post("fallback");
  assert.equal(state.posts.at(-1)?.channel, "api");
  const restored = harness(t, structuredClone(state));
  assert.match(restored.lead.query!({ channel: "docs" }), /draft/);
  assert.deepEqual(state.posts.map(p => p.id), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test("a sparse automatic wake cannot advance board reads past unseen posts", async t => {
  const { swarm, lead, turns, state } = harness(t);
  swarm.add({ name: "qa", brief: "Start" });
  await settle();
  const { tools } = turns[0];
  lead.post("first context");
  lead.post("unaddressed context");
  assert.match(tools.read(0, 2), /first context/);
  turns[0].finish();
  await settle();
  lead.post("@qa next assignment");
  await settle();
  assert.match(turns[1].prompt, /#4 .*next assignment/);
  turns[1].finish();
  await settle();
  assert.deepEqual(state.pendingPosts, {});
  assert.equal(state.cursors?.qa, 2);
  assert.match(tools.read(), /^#3 .*unaddressed context/m);
  assert.match(tools.read(), /No posts after #4/);
});

test("large bursts are delivered in order as complete, bounded wakeups to each recipient", async t => {
  const { swarm, lead, turns, wakes } = harness(t);
  swarm.add({ name: "writer", brief: "Start" });
  await settle();
  for (let i = 1; i <= 3; i++) {
    lead.post(`@writer job ${i} ${"x".repeat(6000)} end ${i}`);
    turns[0].tools.post(`@coordinator report ${i} ${"x".repeat(6000)} end ${i}`);
  }
  for (let i = 1; i <= 3; i++) {
    turns[i - 1].finish();
    await settle();
    assert.equal(turns.length, i + 1);
    for (const text of [turns[i].prompt, wakes[i - 1]]) {
      assert.ok(Buffer.byteLength(text) <= 10 * 1024);
      assert.match(text, new RegExp(`(job|report) ${i} x+ end ${i}`));
    }
  }
  assert.equal(wakes.length, 3);
});

test("direct input is ordered but never merged into a public prompt, snapshot or automatic reply", async t => {
  const { swarm, lead, state, turns, wakes, notices, snapshots } = harness(t);
  swarm.add({ name: "qa", count: 2, brief: "test" });
  await settle();
  for (const target of ["all", "qa", "coordinator", "monitor", "unknown"]) assert.throws(() => swarm.direct(target, "hello"));
  swarm.direct("@qa-1", "secret input @all");
  lead.post("@qa-1 public question");
  swarm.direct("qa-1", "another secret");
  turns[0].finish();
  await settle();
  assert.match(turns[2].prompt, /Private user message.*secret input/s);
  assert.doesNotMatch(turns[2].prompt, /public question/);
  turns[2].finish("secret reply @coordinator");
  await settle();
  assert.match(turns[3].prompt, /public question/);
  assert.doesNotMatch(turns[3].prompt, /secret/);
  turns[3].tools.post("@coordinator verified", "done");
  turns[3].finish("do not duplicate the report");
  await settle();
  assert.match(turns[4].prompt, /another secret/);
  turns[4].fail(new Error("echoes the secret input"));
  await settle();
  assert.doesNotMatch(JSON.stringify({ snapshots, state, wakes, notices }), /secret|do not duplicate/);
  assert.deepEqual(turns.slice(2).map(c => c.name), ["qa-1", "qa-1", "qa-1"]);
});

test("a private correction can unblock a paused worker before a failed assignment is replayed", async t => {
  const { swarm, state, turns, member } = harness(t);
  swarm.add({ name: "qa", brief: "test" });
  await settle();
  turns[0].fail(new Error("blocked"));
  await settle();
  swarm.direct("qa", "private correction");
  await settle();
  assert.match(turns[1].prompt, /private correction/);
  assert.match(turns[1].tools.read(), /brief: test/);
  turns[1].finish("private answer");
  await settle();
  assert.equal(turns.length, 2);
  assert.equal(member("qa").state, "waiting");
  assert.doesNotMatch(JSON.stringify(state), /private/);
});

test("generating a helper brief does not suppress the parent's plain-text report to its owner", async t => {
  const { swarm, turns, wakes, state } = harness(t);
  swarm.add({ name: "parent", brief: "review" });
  await settle();
  swarm.add({ name: "helper", brief: "check one part" }, "parent");
  turns[0].finish("parent result");
  await settle();
  assert.deepEqual(state.posts.slice(1).map(p => [p.from, p.to]), [["parent", ["helper"]], ["parent", ["coordinator"]]]);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0], /parent result/);
});

test("a public final reply without a post reaches only the coordinator", async t => {
  const { swarm, state, turns, wakes } = harness(t);
  swarm.add({ name: "qa", count: 2, brief: "test" });
  await settle();
  turns[0].finish("Report: @all passed");
  turns[1].finish();
  await settle();
  assert.deepEqual(state.posts.at(-1)?.to, ["coordinator"]);
  assert.match(wakes[0], /Report: @all passed/);
  assert.equal(turns.length, 2);
});

test("quota pauses once, retains pending work, and resumes only on explicit input or a model change", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { swarm, lead, member, turns, notices, wakes } = harness(t);
  swarm.add({ name: "qa", count: 2, brief: "test" });
  const original = member("qa-1");
  await settle();
  lead.post("@qa-1 queued before failure");
  turns[0].fail(new Error("429 quota exhausted"));
  await settle();
  assert.equal(original.state, "paused");
  assert.match(lead.status(), /qa-1.*paused.*quota/);
  assert.equal(notices.length, 1);
  assert.match(wakes[0], /qa-1.*quota/s);
  assert.throws(() => swarm.model("all", "host/next"), /working/);
  assert.equal(original.model, "host/default");
  turns[1].finish();
  lead.post("unaddressed news");
  await settle();
  t.mock.timers.tick(90_000);
  await settle();
  assert.equal(turns.length, 2);
  swarm.model("@qa", "host/next");
  await settle();
  assert.equal(turns.length, 3, "waiting worker does not spend tokens on a model change");
  assert.equal(turns[2].model, "host/next");
  assert.equal(original, member("qa-1"));
  assert.equal(original.error, undefined);
  assert.match(turns[2].prompt, /brief: test.*queued before failure/s);
  turns[2].fail(new Error("temporary error"));
  await settle();
  lead.post("@qa-1 try again");
  await settle();
  assert.match(turns[3].prompt, /try again/);
  turns[3].finish();
  await settle();
  assert.equal(original.state, "waiting");
  swarm.model("all", "host/third");
  assert.match(lead.status(), /qa-2.*host\/third/);
  assert.equal(member("coordinator").model, "host/default");
});

test("kill cancels groups permanently, suppresses late turns and permits forks of retired workers", async t => {
  const { swarm, state, member, lead, turns, wakes, notices } = harness(t);
  swarm.add({ name: "worker", count: 2, brief: "test" });
  await settle();
  lead.post("@worker pending work");
  swarm.kill("@worker");
  assert.ok(turns.every(c => c.signal.aborted));
  assert.throws(() => turns[0].tools.post("late"));
  assert.throws(() => swarm.kill("worker-1"));
  assert.throws(() => swarm.kill("monitor"));
  assert.throws(() => swarm.model("worker", "host/other"));
  assert.throws(() => swarm.direct("worker-1", "hello"));
  turns[0].finish("late");
  turns[1].fail(new Error("cancelled"));
  await settle();
  assert.equal(member("worker-2").state, "killed");
  assert.equal(state.posts.length, 3);
  assert.deepEqual([wakes, notices], [[], []]);
  swarm.add({ name: "replacement", brief: "continue", forkFrom: "@worker-2" });
  assert.equal(member("replacement").forkFrom, "worker-2");
  swarm.kill("all");
  assert.equal(member("replacement").state, "killed");
  assert.equal(member("coordinator").state, "waiting");
});

test("helpers use their bound actor's model and restrictions and can manage only direct children", async t => {
  const actors: string[] = [];
  const { swarm, state, member, turns } = harness(t, undefined, {
    async manage(actor, input) {
      actors.push(actor);
      return swarm.add({ name: input.name!, brief: input.brief!, workspace: "inherit", readOnly: false }, actor);
    },
  });
  swarm.add({ name: "parent", brief: "review", model: "host/other", workspace: "branch", readOnly: true });
  swarm.add({ name: "peer", brief: "work", forkFrom: "@coordinator" });
  await settle();
  const { tools } = turns[0];
  const request = { action: "add" as const, name: "helper", brief: "ask @peer and @all", actor: "coordinator" };
  await tools.manage!(request);
  assert.deepEqual(actors, ["parent"]);
  assert.equal(member("peer").forkFrom, "coordinator");
  const helper = member("helper");
  assert.equal(helper.owner, "parent");
  assert.equal(helper.model, "host/other");
  assert.equal(helper.workspace, "branch");
  assert.ok(helper.isolated && helper.readOnly);
  assert.equal(state.posts.at(-1)?.from, "parent");
  assert.deepEqual(state.posts.at(-1)?.to, ["helper"]);
  await assert.rejects(tools.manage!({ action: "finish" }), /coordinator/);
  for (const target of ["parent", "peer", "coordinator"]) assert.throws(() => swarm.kill(target, "parent"));
  for (const target of ["peer", "coordinator"]) {
    assert.throws(() => swarm.model(target, "host/other", "parent"));
    assert.throws(() => swarm.add({ name: "fork", brief: "work", forkFrom: target }, "parent"));
  }
  swarm.add({ name: "sub", brief: "work", forkFrom: "helper" }, "helper");
  assert.throws(() => swarm.add({ name: "deep", brief: "work" }, "sub"), /generations/);
  assert.throws(() => swarm.kill("sub", "parent"));
  swarm.model("parent", "host/next", "parent");
  assert.equal(turns[0].model, "host/other");
  await settle();
  for (const turn of turns) turn.finish();
  await settle();
  assert.equal(turns.length, 4);
  swarm.model("all", "host/helpers", "parent");
  assert.equal(helper.model, "host/helpers");
  assert.equal(member("sub").model, "host/other");
  swarm.direct("parent", "continue");
  await settle();
  assert.equal(turns[4].model, "host/next");
  swarm.kill("all", "parent");
  assert.equal(helper.state, "killed");
  swarm.add({ name: "fork", brief: "continue", forkFrom: "helper" }, "parent");
  swarm.kill("parent");
  assert.equal(member("sub").state, "waiting");
  assert.equal(member("peer").state, "waiting");
  assert.equal(member("fork").state, "working");
  await assert.rejects(tools.manage!(request), /not active/);
  assert.throws(() => swarm.add({ name: "again", brief: "new" }, "parent"));
});

test("helper churn stays capped across kills and restoration; invalid ownership cannot be restored", t => {
  const { swarm, state } = harness(t);
  swarm.add({ name: "lead", brief: "check", isolated: true, readOnly: true });
  for (const name of ["one", "two"]) {
    swarm.add({ name, count: 8, brief: "work" }, "lead");
    swarm.kill(name, "lead");
  }
  const restored = harness(t, structuredClone(state));
  assert.throws(() => restored.swarm.add({ name: "more", brief: "work" }, "lead"), /lifetime/);
  for (const patch of [{ owner: "missing" }, { owner: "one-1" }, { readOnly: false },
    { isolated: false, workspace: "inherit" }, { forkFrom: "coordinator" }]) {
    const saved = structuredClone(state);
    Object.assign(saved.members[3], patch);
    assert.throws(() => harness(t, saved));
  }
});

test("monitor waits for all activity to end and cannot cycle on its own wakeups", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { swarm, state, turns, wakes, lead } = harness(t);
  swarm.add({ name: "qa", brief: "review" });
  await settle();
  t.mock.timers.tick(240_000);
  swarm.coordinator(true);
  turns[0].finish();
  await settle();
  t.mock.timers.tick(240_000);
  assert.equal(state.posts.length, 1);
  swarm.coordinator(false);
  t.mock.timers.tick(179_999);
  assert.equal(state.posts.length, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(state.posts.at(-1)?.from, "monitor");
  assert.match(wakes[0], /@monitor.*@coordinator.*\[stall\]/);
  swarm.coordinator(true);
  lead.post("still waiting");
  swarm.coordinator(false);
  t.mock.timers.tick(180_000);
  await settle();
  assert.equal(wakes.length, 1);
  assert.equal(turns.length, 1);
  lead.post("@qa continue");
  await settle();
  turns[1].finish();
  await settle();
  t.mock.timers.tick(180_000);
  await settle();
  assert.equal(wakes.length, 2);
  lead.post("@monitor resume");
  t.mock.timers.tick(180_000);
  await settle();
  assert.equal(wakes.length, 3);
  assert.equal(turns.length, 2);
});

test("restoring a paused worker is inert; an explicit model resume arms one stall warning", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = harness(t);
  first.swarm.add({ name: "qa", brief: "review" });
  await settle();
  first.turns[0].fail(new Error("quota"));
  await settle();
  const { swarm, state, turns, wakes } = harness(t, structuredClone(first.state));
  first.swarm.dispose();
  t.mock.timers.tick(240_000);
  await settle();
  assert.deepEqual([turns, wakes], [[], []]);
  swarm.model("qa", "host/new");
  await settle();
  turns[0].finish();
  await settle();
  t.mock.timers.tick(180_000);
  await settle();
  assert.equal(state.posts.at(-1)?.from, "monitor");
  assert.equal(wakes.length, 1);
  swarm.coordinator(true);
  swarm.coordinator(false);
  t.mock.timers.tick(240_000);
  await settle();
  assert.equal(wakes.length, 1);
  assert.equal(turns.length, 1);
});

test("completion parks the same roster without polling; direct and public work can continue", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { swarm, state, turns, member, lead, wakes } = harness(t);
  swarm.add({ name: "qa", brief: "review" });
  const qa = member("qa");
  await settle();
  turns[0].tools.post("@coordinator [done] verified");
  turns[0].tools.wait!({ mentions_only: false });
  turns[0].finish();
  await settle();
  assert.equal(state.done, false);
  assert.equal(qa.progress, "done");
  lead.post("[done] shipped");
  assert.equal(state.done, true);
  assert.equal(member("coordinator").progress, "done");
  assert.equal(state.posts.length, 3);
  t.mock.timers.tick(600_000);
  await settle();
  assert.equal(wakes.length, 1);
  assert.equal(turns.length, 1);
  swarm.direct("qa", "private followup");
  await settle();
  assert.match(turns[1].prompt, /private followup/);
  assert.equal(qa.progress, undefined);
  turns[1].finish("private reply");
  await settle();
  assert.equal(state.posts.length, 3);
  swarm.followUp();
  assert.equal(state.done, false);
  assert.equal(member("coordinator").progress, undefined);
  swarm.finish("second report @all");
  assert.equal(state.posts.at(-1)?.text, "[done] second report @all");
  assert.deepEqual(state.posts.at(-1)?.to, []);
  lead.post("@qa [done] check the report");
  assert.equal(state.done, false);
  assert.equal(member("qa"), qa);
  await settle();
  assert.equal(turns.length, 3);
  assert.match(turns[2].prompt, /check the report/);
  turns[2].tools.post("[done] verified again");
  assert.equal(state.done, false);
  lead.post("[done] @qa one more");
  assert.equal(state.done, false);
  swarm.finish("[done] final");
  assert.equal(state.posts.at(-1)?.text, "[done] final");
  swarm.stop("Stopped by the user.");
  assert.equal(state.stopped, true);
  assert.equal(turns[2].signal.aborted, true);
});

test("finish preserves active and queued work; late results reopen and reach the coordinator", async t => {
  const { swarm, state, turns, wakes, lead } = harness(t);
  swarm.add({ name: "qa", brief: "review" });
  await settle();
  lead.post("@qa next task");
  swarm.add({ name: "other", brief: "help" });
  swarm.board("other").post("@coordinator queued");
  swarm.finish("ready");
  assert.equal(state.done, true);
  assert.equal(turns[0].signal.aborted, false);
  assert.deepEqual(state.pendingPosts, { qa: [1, 2], other: [3], coordinator: [4] });
  await settle();
  assert.match(wakes[0], /queued/);
  assert.equal(turns[1].name, "other");
  turns[0].finish("late results");
  await settle();
  assert.equal(state.done, false);
  assert.match(wakes[1], /late results/);
  assert.match(turns[2].prompt, /next task/);
  turns[1].finish();
  turns[2].finish();
  await settle();
  assert.deepEqual(state.pendingPosts, {});
});

for (const action of ["stop", "dispose"] as const) {
  test(`${action} cancels in-flight and queued work, including coordinator and monitor callbacks`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { swarm, state, lead, turns, wakes, notices, snapshots } = harness(t);
    swarm.add({ name: "qa", brief: "review" });
    await settle();
    turns[0].tools.post("@coordinator queued");
    swarm.direct("qa", "private");
    swarm.add({ name: "next", brief: "start" });
    if (action === "stop") swarm.stop("Done @all");
    else swarm.dispose();
    assert.equal(turns[0].signal.aborted, true);
    assert.equal(state.done, action === "stop");
    assert.equal(!!state.stopped, action === "stop");
    assert.throws(() => swarm.followUp());
    assert.throws(() => turns[0].tools.wait!({}));
    if (state.done) {
      assert.equal(state.posts.at(-1)?.text, "Done @all");
      assert.deepEqual(state.posts.at(-1)?.to, []);
    }
    const snapshotCount = snapshots.length;
    turns[0].finish("late");
    swarm.coordinator(true);
    assert.throws(() => turns[0].tools.post("late"));
    assert.throws(() => lead.post("new"));
    assert.throws(() => swarm.add({ name: "oops", brief: "work" }));
    assert.throws(() => swarm.direct("qa", "new"));
    t.mock.timers.tick(240_000);
    await settle();
    assert.equal(turns.length, 1);
    assert.equal(snapshots.length, snapshotCount);
    assert.deepEqual([wakes, notices], [[], []]);
  });
}

test("closing a quiet swarm disarms an already scheduled monitor", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const finished = harness(t);
  const disposed = harness(t);
  for (const runtime of [finished, disposed]) {
    runtime.swarm.add({ name: "qa", brief: "review" });
    await settle();
    runtime.turns[0].finish();
  }
  await settle();
  finished.swarm.finish("complete");
  disposed.swarm.dispose();
  t.mock.timers.tick(240_000);
  await settle();
  assert.equal(finished.state.posts.length, 2);
  assert.equal(disposed.state.posts.length, 1);
  assert.deepEqual([finished.wakes, disposed.wakes], [[], []]);
});

test("restoration is inert; interrupted work resumes with public mail and IDs, not private input", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const first = harness(t);
  first.swarm.add({ name: "qa", brief: "review" });
  await settle();
  first.turns[0].finish();
  await settle();
  first.lead.post("@qa interrupted");
  await settle();
  first.lead.post("@qa queued");
  first.swarm.direct("qa", "private");
  const saved: State = JSON.parse(JSON.stringify(first.state));
  first.swarm.dispose();
  const { swarm, state, member, turns, wakes, snapshots } = harness(t, saved);
  t.mock.timers.tick(240_000);
  await settle();
  assert.deepEqual([turns, wakes, snapshots], [[], [], []]);
  assert.equal(member("qa").state, "paused");
  swarm.model("qa", "other/model");
  await settle();
  assert.match(turns[0].prompt, /interrupted.*queued/s);
  assert.doesNotMatch(turns[0].prompt, /private|brief/);
  turns[0].tools.post("@coordinator finished");
  assert.equal(state.posts.at(-1)?.id, 4);
  assert.throws(() => harness(t, { ...saved, id: "../outside" }), /ID/);
  assert.throws(() => harness(t, { ...saved, posts: [{ ...saved.posts[0], id: 2 }] }), /post|cursor/);
});

test("out-of-order reads remove queued mail from the journal, not just the live queue", async t => {
  const live = harness(t);
  live.swarm.add({ name: "qa", brief: "review" });
  await settle();
  live.lead.post("@qa already seen");
  assert.deepEqual(live.state.pendingPosts, { qa: [1, 2] });
  assert.match(live.turns[0].tools.read(1, 1), /already seen/);
  assert.deepEqual(live.snapshots.at(-1)?.pendingPosts, { qa: [1] });
  live.turns[0].finish();
  await settle();
  live.lead.post("@qa retry this");
  await settle();
  live.turns[1].fail(new Error("quota"));
  await settle();
  const saved = live.snapshots.at(-1)!;
  assert.deepEqual(saved.pendingPosts, { qa: [3] });
  const restored = harness(t, structuredClone(saved));
  live.swarm.model("qa", "host/other");
  restored.swarm.model("qa", "host/other");
  await settle();
  assert.equal(restored.turns[0].prompt, live.turns[2].prompt);
  assert.match(restored.turns[0].prompt, /retry this/);
  assert.doesNotMatch(restored.turns[0].prompt, /already seen|brief/);
});

test("reading an in-flight assignment cannot erase it on interruption or quota failure", async t => {
  const live = harness(t);
  live.swarm.add({ name: "qa", brief: "first assignment" });
  await settle();
  live.swarm.direct("qa", "private follow-up");
  assert.match(live.turns[0].tools.read(), /first assignment/);
  const interrupted = live.snapshots.at(-1)!;
  live.turns[0].fail(new Error("quota"));
  await settle();
  const paused = live.snapshots.at(-1)!;
  live.swarm.model("qa", "host/next");
  await settle();
  for (const saved of [interrupted, paused]) {
    assert.equal(saved.cursors?.qa, 1);
    assert.deepEqual(saved.pendingPosts, { qa: [1] });
    assert.doesNotMatch(JSON.stringify(saved), /private follow-up/);
    const restored = harness(t, JSON.parse(JSON.stringify(saved)));
    restored.swarm.model("qa", "host/next");
    await settle();
    assert.equal(restored.turns[0].prompt, live.turns[1].prompt);
    assert.match(restored.turns[0].prompt, /first assignment/);
    restored.turns[0].finish();
    await settle();
    assert.deepEqual(restored.state.pendingPosts, {});
    assert.equal(restored.turns.length, 1);
  }
});

test("restored pending IDs must be ordered, unique and addressed to their recipient", async t => {
  const { swarm, state, lead } = harness(t);
  swarm.add({ name: "qa", brief: "first" });
  lead.post("@qa second");
  lead.post("not for qa");
  for (const qa of [[0], [1, 1], [2, 1], [3], [4]]) {
    assert.throws(() => harness(t, { ...structuredClone(state), pendingPosts: { qa } }), /pending post/);
  }
  swarm.kill("qa");
  assert.deepEqual(state.pendingPosts, {});
});

test("a failed coordinator delivery stays pending; transient persistence errors do not abort workers", async t => {
  let failSave = true;
  let failWake = true;
  const delivered: string[] = [];
  const { swarm, turns, notices, member } = harness(t, undefined, {
    changed: () => {
      if (failSave) throw new Error("save failed");
    },
    wake: text => {
      if (failWake) throw new Error("wake failed");
      delivered.push(text);
    },
  });
  swarm.add({ name: "qa", brief: "review" });
  failSave = false;
  await settle();
  turns[0].tools.post("@coordinator first");
  await settle();
  failWake = false;
  turns[0].tools.post("@coordinator second");
  turns[0].finish();
  await settle();
  assert.match(notices[0], /save failed/);
  assert.match(notices[1], /wake failed/);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /first.*second/s);
  assert.equal(member("qa").state, "waiting");
});
