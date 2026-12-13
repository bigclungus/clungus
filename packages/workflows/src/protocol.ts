export interface RoomInput {
  roomId: string;
}

export interface JobInput extends RoomInput {
  threadRoomId?: string;
  jobId: string;
  objective: string;
  retryOf?: string;
  previousResult?: string;
}

export interface Steering {
  id: string;
  text: string;
  reportRejection?: boolean;
}

export function conversationWorkflowId(roomId: string): string {
  return `room:${roomId}`;
}

export function jobWorkflowId(jobId: string): string {
  return `job:${jobId}`;
}
