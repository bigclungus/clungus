import { ApplicationFailure, proxyActivities, workflowInfo } from "@temporalio/workflow";
import type { CommandRequest, runCommand } from "./commands.js";

const commands = proxyActivities<{ runCommand: typeof runCommand }>({
  startToCloseTimeout: "6 minutes",
  retry: { maximumAttempts: 3 },
});

export async function RunCommand(request: Omit<CommandRequest, "operationId">) {
  const operationId = `scheduled:${workflowInfo().firstExecutionRunId}`;
  const result = await commands.runCommand({ ...request, operationId });
  if (result.status !== "completed") {
    throw ApplicationFailure.nonRetryable(
      `Command ${operationId} ${result.status}`, "CommandFailure", result,
    );
  }
  return result;
}
