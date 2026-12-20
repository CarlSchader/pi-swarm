import type { Channel, Member, Post } from "./types.ts";

export function channelName(name: string): string {
  const bare = typeof name === "string" ? name.replace(/^#/, "").toLowerCase() : "";
  if (bare.length > 32 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(bare)) throw new Error("Invalid channel name.");
  return bare;
}

/** Main is always visible. Explicit reads and mentions can cross subscriptions. */
export function visible(m: Member, post: Post): boolean {
  return !post.channel || m.role === "coordinator" || !!m.channels?.includes(post.channel) || post.to.includes(m.name);
}

export function matches(m: Member, name: string): boolean {
  return m.role !== "monitor" && m.state !== "killed" && (name === "all" || m.name === name || m.group === name);
}

function prose(text: string): string {
  const paragraphs: string[] = [];
  const lines: string[] = [];
  function flush() {
    if (!lines.length) return;
    // Match equal backtick runs before dropping indented lines: a continuation
    // can close a span. Keep a non-space placeholder so indentation is unchanged.
    const plain = lines.join("\n").replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, "`");
    paragraphs.push(plain.replace(/^(?: {4}|\t).*$/gm, ""));
    lines.length = 0;
  }

  let fence: { depth: number; run: string; maxIndent: number } | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const prefix = raw.match(/^(?: {0,3}>[ \t]?)+/)?.[0] ?? "";
    const depth = prefix.split(">").length - 1;
    const line = raw.slice(prefix.length);
    if (fence && depth < fence.depth) fence = undefined; // End of the enclosing blockquote.
    if (fence) {
      const close = line.match(/^( *)(`+|~+)[ \t]*$/);
      if (depth === fence.depth && close?.[2].startsWith(fence.run) && close[1].length <= fence.maxIndent) {
        fence = undefined;
      }
      continue;
    }
    // A backtick fence's info string cannot contain backticks. A same-line
    // triple-backtick span is inline code, not the start of a new block.
    const marker = line.match(/^( {0,3}(?:[-+*]|\d+[.)]) +)? {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker && (marker[2][0] === "~" || !marker[3].includes("`"))) {
      flush();
      // The three-space allowance is relative to the list item's content.
      fence = { depth, run: marker[2], maxIndent: (marker[1]?.length ?? 0) + 3 };
    } else if (!line.trim()) {
      flush();
    } else if (lines.length || !/^(?: {4}|\t)/.test(line)) {
      lines.push(line);
    }
  }
  flush();
  return paragraphs.join("\n");
}

function mentions(text: string): Set<string> {
  const names = new Set<string>();
  // Exclude emails, escaped @s, paths and scoped packages; don't match a prefix of a longer name.
  for (const match of prose(text).matchAll(/(?<![\p{L}\p{N}_.+/@\\-])@(#?[a-zA-Z][\w-]*)(?![\p{L}\p{N}_/-]|\.\w)/gu)) {
    const name = match[1].toLowerCase();
    if (name === "#main") throw new Error("@#main is not a channel mention. Use @all to address everyone.");
    if (name === "name" || name === "mention") throw new Error(`Quote the placeholder @${name} in backticks or use a real member.`);
    names.add(name);
  }
  return names;
}

export function recipients(from: string, text: string, members: readonly Member[], channels: readonly Channel[] = []) {
  const names = mentions(text);
  const to = new Set<Member>();
  const unknown: string[] = [];
  for (const name of names) {
    if (name === "monitor") continue; // A local timer, never a model or inbox.
    const channel = name.startsWith("#") && channels.find(c => c.name === name.slice(1) && !c.archived);
    const recipients = members.filter(m => channel
      ? m.role === "coordinator" || (m.state !== "killed" && m.channels?.includes(channel.name))
      : matches(m, name));
    if (!recipients.length) unknown.push(`@${name}`);
    for (const m of recipients) if (m.name !== from) to.add(m);
  }
  const warning = unknown.length ? ` Warning: unknown, killed or inactive: ${unknown.join(", ")}.` : "";
  return { to: [...to], warning, monitor: names.has("monitor"), mentioned: names.size > 0 };
}
