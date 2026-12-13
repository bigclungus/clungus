import type { ModelStepInput, ModelStepResult } from "../../harness/src/index.js";
import type { JobInput, RoomInput } from "./protocol.js";
import type { RoomMemory } from "./room-memory.js";

export type JobStatus = "running" | "completed" | "failed" | "cancelled" | "needs_attention";

export interface Activities {
  loadRoom(roomId: string): Promise<{
    cursor: number;
    events: { seq: number; authorName: string; content: string }[];
    context: string;
    memory?: RoomMemory;
    isGuild?: boolean;
    priorReplies?: {throughSeq:number; state:string; text:string}[];
  }>;
  finishTurn(input: RoomInput & { cursor: number; text: string; replyToId?: string }): Promise<void>;
  resolveReplyTarget(roomId: string, target: {seq?: number; messageId?: string}): Promise<string | null>;
  modelStep(input: ModelStepInput & { jobRoomId?: string }): Promise<ModelStepResult>;
  toolStep(input: RoomInput & {
    jobId?: string;
    operationId: string;
    name: string;
    args: Record<string, unknown>;
  }): Promise<string>;
  jobState(input: JobInput & { status: JobStatus; detail: string }): Promise<void>;
  loadJobContext(roomId: string, jobId: string): Promise<string>;
  loadJobMemory(roomId: string, jobId: string): Promise<RoomMemory>;
}
