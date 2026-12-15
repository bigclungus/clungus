import type { ModelStepInput, ModelStepResult } from "../../harness/src/index.js";
import type { JobInput, RoomInput } from "./protocol.js";
import type { RoomMemory } from "./room-memory.js";
import type { JobDigest, JobObservations } from "./job-context.js";

export type JobStatus = "running" | "waiting" | "completed" | "failed" | "cancelled" | "needs_attention";

export interface MinecraftActivities {
  runMinecraftCommand(input: RoomInput & { jobId?: string; args: Record<string, unknown> }): Promise<string>;
}

export interface Activities {
  foregroundTool(input: RoomInput & { operationId:string; name:string; args:Record<string,unknown>; deadline:number }): Promise<string>;
  compactJobContext(input:JobDigest & {objective:string}):Promise<string | null>;
  restoreJobContext(roomId:string,jobId:string):Promise<{digest:JobDigest; observations:JobObservations}>;
  loadRoom(roomId: string): Promise<{
    cursor: number;
    events: { seq: number; authorName: string; content: string }[];
    context: string;
    memory?: RoomMemory;
    isGuild?: boolean;
    craftChat?: boolean;
    craftConsole?: boolean;
    priorReplies?: {throughSeq:number; state:string; text:string}[];
    recentJobs?: string;
  }>;
  finishTurn(input: RoomInput & { cursor: number; text: string; replyToId?: string }): Promise<void>;
  resolveReplyTarget(roomId: string, target: {seq?: number; messageId?: string}): Promise<string | null>;
  modelStep(input: ModelStepInput & { jobRoomId?: string; foregroundRoomId?: string; attachmentRoomId?: string }): Promise<ModelStepResult>;
  toolStep(input: RoomInput & {
    jobId?: string;
    operationId: string;
    name: string;
    args: Record<string, unknown>;
  }): Promise<string>;
  jobState(input: JobInput & { status: JobStatus; detail: string; milestone?:boolean; waitRound?:number }): Promise<void>;
  rejectJobGuidance(roomId:string, jobId:string, operationId:string, reason:"closing"|"full"): Promise<void>;
  lookupJob(roomId:string, jobId:string, latestAttempt?:boolean): Promise<{jobId:string; status:string; detail:string; objective:string; threadRoomId?:string|null} | null>;
  loadJobContext(roomId: string, jobId: string): Promise<string>;
  loadJobMemory(roomId: string, jobId: string): Promise<RoomMemory & {craftConsole?: boolean}>;
}
