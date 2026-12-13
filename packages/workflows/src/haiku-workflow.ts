import { ScheduleActionStartWorkflow } from "@temporalio/client";
import dayjs from "dayjs";
import { CANCEL_REQUESTED } from "./context";
import type { DailyHaikuOptions } from "./tools";

export interface DailyHaikuResult {
  haiku: string;
  published: boolean;
}

export async function dailyHaikuWorkflow(
  options: DailyHaikuOptions,
): Promise<DailyHaikuResult> {
  const haiku = await options.generateHaiku({
    topic: options.topic ?? "",
    seed: dayjs().format("YYYY-MM-DD"),
  });
  const published = await options.publishHaiku({
    haiku,
    day: dayjs().format("YYYY-MM-DD"),
  });
  return { haiku, published };
}

export const dailyHaikuScheduleSpec = {
  action: new ScheduleActionStartWorkflow(dailyHaikuWorkflow, {
    topic: "",
    generateHaiku: "generateHaiku",
    publishHaiku: "publishHaiku",
  } as never),
};
