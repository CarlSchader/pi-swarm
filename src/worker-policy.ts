import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, hasTrustRequiringProjectResources, parseArgs, type Args, type ExtensionContext } from "@earendil-works/pi-coding-agent";

// Mirror Pi's agent-dir pre-pass. getAgentDir() already includes its effect.
function launchArgs() {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length && argv[i] !== "--"; i++) {
    if (argv[i] === "--agent-dir") argv.splice(i--, 2);
  }
  return parseArgs(argv);
}

// Never put a string value (possibly a credential) into a second argv.
function extensionFlags(cli: Args) {
  const flags: string[] = [];
  for (const [name, value] of cli.unknownFlags) {
    if (value !== true || !/^[a-zA-Z][\w-]*$/.test(name)) throw new Error("Cannot safely inherit a valued extension flag");
    flags.push(`--${name}`);
  }
  return flags.sort();
}

// Check the effective CLI in the child too: a launcher may inject flags.
export function policyTag(trusted: boolean, cli = launchArgs()) {
  return JSON.stringify([trusted, extensionFlags(cli)]);
}

// Fingerprint Pi's trust-gated resources, including ignored files and helpers
// inside extension directories. Never follow links or scan an unbounded tree
// synchronously during session_start. Unknown resource layouts stay disabled.
function resources(cwd: string, relocated = false) {
  if (!hasTrustRequiringProjectResources(cwd)) return undefined;
  const root = realpathSync(cwd);
  const hash = createHash("sha256");
  let entries = 0;
  let bytes = 0;
  function visit(path: string) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (++entries > 4096 || (bytes += stat.size) > 32 * 1024 ** 2 || (!stat.isFile() && !stat.isDirectory())) {
      throw new Error("Cannot verify linked, special or oversized Pi resources");
    }
    hash.update(JSON.stringify([relative(root, path), stat.isFile() ? stat.size : null]));
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(path, name));
    } else {
      const data = readFileSync(path);
      hash.update(data);
      // Shared sessions resolve packages and resource paths in the original
      // trusted cwd. Replaying them from a different directory is not equivalent.
      if (relocated && path === join(root, CONFIG_DIR_NAME, "settings.json")) {
        let settings;
        try { settings = JSON.parse(data.toString().replace(/^\uFEFF/, "")); }
        catch { throw new Error("Cannot verify relocated project settings"); }
        for (const key of ["extensions", "packages", "skills", "themes", "prompts"]) {
          if (settings[key]?.length) throw new Error("Project resource paths cannot be safely relocated");
        }
      }
    }
  }
  const config = join(root, CONFIG_DIR_NAME);
  if (lstatSync(config, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Linked Pi config");
  for (const name of ["settings.json", "mcp.json", "extensions", "skills", "themes", "prompts", "SYSTEM.md", "APPEND_SYSTEM.md"]) {
    visit(join(config, name));
  }
  const home = realpathSync(homedir());
  for (let dir = root; ; dir = dirname(dir)) {
    if (dir !== home) {
      const agents = join(dir, ".agents");
      if (lstatSync(agents, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Linked agents config");
      visit(join(agents, "skills"));
    }
    if (dirname(dir) === dir) break;
  }
  return hash.digest("hex");
}

/** In-memory only. Capture during session_start, never from persisted swarm data. */
export type WorkerPolicy = (ctx: ExtensionContext, cwd: string) => { args: string[]; tag: string };

export function capturePolicy(ctx: ExtensionContext): WorkerPolicy {
  try {
    const cwd = ctx.cwd;
    const trusted = ctx.isProjectTrusted();
    // Pi reports a resource-free directory as trusted even with defaultProjectTrust=never.
    const fingerprint = trusted ? resources(cwd) : undefined;
    const parent = launchArgs();
    const tag = policyTag(!!fingerprint, parent);
    const args = ["--no-mcp", "--agent-dir", resolve(getAgentDir()), fingerprint ? "--approve" : "--no-approve"];
    if (parent.noExtensions) args.push("--no-extensions");
    if (parent.noContextFiles) args.push("--no-context-files");
    if (parent.noSkills) args.push("--no-skills");
    for (const path of parent.extensions ?? []) {
      args.push("-e", /^(?:builtin:|npm:|git:|https?:|~\/)/.test(path) ? path : resolve(path));
    }
    args.push(...extensionFlags(parent));
    return (current, work) => {
      if (current.cwd !== cwd || current.isProjectTrusted() !== trusted ||
          (trusted && (resources(cwd) !== fingerprint || (work !== cwd && resources(work, true) !== fingerprint)))) {
        throw new Error("Worker project trust or resources differ from session start; refusing to launch");
      }
      return { args, tag };
    };
  } catch {
    // A bad worker policy must not interfere with the coordinator session.
    return () => { throw new Error("Cannot safely inherit project resources or extension flags from session start"); };
  }
}
