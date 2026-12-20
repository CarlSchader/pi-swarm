export type Role = "coordinator" | "worker" | "verifier" | "monitor";
export type MemberState = "working" | "waiting" | "killed" | "paused";
export type Workspace = "inherit" | "share" | "branch";

export interface WaitSpec {
  since?: number;
  mentions_only?: boolean;
}

export interface ReadSpec {
  since?: number;
  after?: number;
  limit?: number;
  seqs?: number[];
  status?: boolean;
  channel?: string;
}

export interface Channel {
  name: string;
  topic?: string;
  creator: string;
  archived?: boolean;
}

export interface ChannelSpec {
  op: "create" | "list" | "archive" | "subscribe" | "unsubscribe";
  channel?: string;
  topic?: string;
  name?: string;
}

export interface Member {
  name: string;
  role: Role;
  state: MemberState;
  model: string;
  brief: string;
  group?: string;
  owner?: string;
  channels?: string[];
  workspace?: Workspace;
  wait?: WaitSpec;
  isolated?: boolean;
  readOnly?: boolean;
  forkFrom?: string;
  error?: string;
  progress?: string;
}

export interface Post {
  id: number;
  /** Unix time in milliseconds. */
  time: number;
  from: string;
  text: string;
  channel?: string;
  /** Expanded member names without the @ prefix. */
  to: string[];
}

export interface State {
  id: string;
  title: string;
  goal: string;
  done: boolean;
  stopped?: boolean;
  channels?: Channel[];
  members: Member[];
  posts: Post[];
  /** End of the contiguous board history seen by each member. */
  cursors?: Record<string, number>;
  /** Public post IDs awaiting delivery by member, in order (in-flight batch first). */
  pendingPosts?: Record<string, number[]>;
}

export interface Add {
  name: string;
  brief: string;
  model?: string;
  role?: "worker" | "verifier";
  count?: number;
  channels?: string[];
  workspace?: Workspace;
  isolated?: boolean;
  readOnly?: boolean;
  forkFrom?: string;
}

export type Manage = Partial<Add> & Partial<ChannelSpec> & {
  action: "title" | "add" | "kill" | "model" | "models" | "status" | "finish" | "channel";
  title?: string;
  summary?: string;
  target?: string;
  query?: string;
  fork?: string;
  n?: number;
  all?: boolean;
};

export interface BoardTools {
  post(text: string, progress?: string, channel?: string): string;
  read(after?: number, limit?: number): string;
  query?(spec: ReadSpec): string;
  wait?(spec: WaitSpec): string;
  manage?(input: Manage): Promise<string>;
  status(): string;
}

export interface Hooks {
  run(member: Member, prompt: string, signal: AbortSignal, tools: BoardTools): Promise<string | undefined>;
  manage?(actor: string, input: Manage): Promise<string>;
  wake(text: string): void;
  /** Live state: take a snapshot synchronously if retaining it. */
  changed(state: State): void;
  notify(text: string): void;
}
