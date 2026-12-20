export type Role = "coordinator" | "worker" | "verifier" | "monitor";
export type MemberState = "working" | "waiting" | "killed" | "paused";

export interface Member {
  name: string;
  role: Role;
  state: MemberState;
  model: string;
  brief: string;
  group?: string;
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
  /** Expanded member names without the @ prefix. */
  to: string[];
}

export interface State {
  id: string;
  title: string;
  goal: string;
  done: boolean;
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
  isolated?: boolean;
  readOnly?: boolean;
  forkFrom?: string;
}

export interface BoardTools {
  post(text: string, progress?: string): string;
  read(after?: number, limit?: number): string;
  status(): string;
}

export interface Hooks {
  run(member: Member, prompt: string, signal: AbortSignal, tools: BoardTools): Promise<string | undefined>;
  wake(text: string): void;
  /** Live state: take a snapshot synchronously if retaining it. */
  changed(state: State): void;
  notify(text: string): void;
}
