import { Type } from "typebox";

const count = Type.Optional(Type.Integer({ minimum: 1, description: "Number of workers in a numbered group" }));
const fork = Type.Optional(Type.String({
  pattern: "^@?[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$", description: "Member name whose saved conversation to fork, never a path",
}));
const since = Type.Optional(Type.Integer({ minimum: 0, description: "Exclusive board post number" }));
const channel = Type.Optional(Type.String({ description: "Channel name" }));

/** Shared declarations only. The board binds the caller and enforces permissions. */
export const manageSchema = Type.Object({
  action: Type.Enum(["title", "add", "status", "models", "model", "kill", "finish", "channel"] as const, { type: "string" }),
  title: Type.Optional(Type.String({ description: "Short swarm title" })),
  name: Type.Optional(Type.String({ description: "Member or group name without @" })),
  target: Type.Optional(Type.String({ description: "Member, group, or all for model/kill" })),
  all: Type.Optional(Type.Boolean({ description: "Target all managed workers for model/kill" })),
  brief: Type.Optional(Type.String({ description: "Public assignment for add" })),
  role: Type.Optional(Type.Enum(["worker", "verifier"] as const, { type: "string" })),
  n: count,
  count,
  workspace: Type.Optional(Type.Enum(["inherit", "share", "branch"] as const, { type: "string",
    description: "Use the existing checkout, a linked worktree, or an independent local clone" })),
  isolated: Type.Optional(Type.Boolean({ description: "Legacy alias for a separate working copy" })),
  readOnly: Type.Optional(Type.Boolean({ description: "For explicit file-only work: disable shell, edit and write for this worker and all descendants. Omit for command-based checks." })),
  fork,
  forkFrom: fork,
  model: Type.Optional(Type.String({ description: "Exact provider/model for add or model" })),
  query: Type.Optional(Type.String({ description: "Filter available models by substring" })),
  summary: Type.Optional(Type.String({ description: "Public completion report for finish" })),
  channels: Type.Optional(Type.Array(Type.String(), { description: "Additional subscriptions; first is default for posts" })),
  channel,
  op: Type.Optional(Type.Enum(["create", "list", "subscribe", "unsubscribe", "archive"] as const, { type: "string" })),
  topic: Type.Optional(Type.String()),
}, { additionalProperties: false });

export const readSchema = Type.Object({
  since,
  after: since,
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
  seqs: Type.Optional(Type.Array(Type.Integer({ minimum: 0 }), { description: "Specific post numbers instead of pagination" })),
  status: Type.Optional(Type.Boolean({ description: "Include swarm status" })),
  channel,
}, { additionalProperties: false });

export const waitSchema = Type.Object({
  since,
  mentions_only: Type.Optional(Type.Boolean({ description: "Wake only on mentions (default); false for all relevant posts" })),
}, { additionalProperties: false });

export const postSchema = Type.Object({
  text: Type.String({ minLength: 1 }),
  progress: Type.Optional(Type.String()),
  channel,
}, { additionalProperties: false });
