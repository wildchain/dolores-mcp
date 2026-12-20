import { z } from "zod";

const inference = z.object({
  stage: z.enum(["intent", "comparison"]),
  status: z.enum(["completed", "failed"]),
  ms: z.number(),
  model: z.string().optional(),
  tokens: z.number().optional(),
  reason: z.string().optional(),
});
export const activitySchema = z.object({
  version: z.literal(1),
  source: z.string(),
  elapsedMs: z.number(),
  steps: z.array(
    z.object({ step: z.number(), message: z.string(), offsetMs: z.number() }),
  ),
  fireworks: z.object({
    status: z.enum(["completed", "fallback", "skipped"]),
    requestedModel: z.string().nullable(),
    attempts: z.number(),
    completed: z.number(),
    ms: z.number(),
    calls: z.array(inference),
  }),
  discovery: z
    .object({
      ms: z.number(),
      considered: z.number(),
      shortlisted: z.number(),
      reused: z.boolean(),
    })
    .optional(),
  intelligence: z
    .object({
      ms: z.number(),
      perCallRates: z.number(),
      usageRecords: z.number(),
    })
    .optional(),
});
type Activity = z.infer<typeof activitySchema>;

export class ActivityLog {
  private start = performance.now();
  private steps: Activity["steps"] = [];
  private calls: Activity["fireworks"]["calls"] = [];
  discovery?: Activity["discovery"];
  intelligence?: Activity["intelligence"];

  step(step: number, message: string) {
    this.steps.push({
      step,
      message,
      offsetMs: performance.now() - this.start,
    });
  }

  async measure<T>(
    stage: "intent" | "comparison",
    run: (record: z.infer<typeof inference>) => Promise<T>,
  ): Promise<T> {
    const start = performance.now();
    const record: z.infer<typeof inference> = {
      stage,
      status: "completed",
      ms: 0,
    };
    this.calls.push(record);
    try {
      return await run(record);
    } catch (error) {
      record.status = "failed";
      record.reason =
        error instanceof Error && /^Fireworks HTTP \d+$/.test(error.message)
          ? error.message
          : error instanceof Error && error.name === "TimeoutError"
            ? "Timeout"
            : error instanceof TypeError
              ? "Request failed"
              : "Invalid model response";
      throw error;
    } finally {
      record.ms = performance.now() - start;
    }
  }

  finish(source: string, model: string): Activity {
    const completed = this.calls.filter((c) => c.status === "completed").length;
    return {
      version: 1,
      source,
      steps: this.steps,
      elapsedMs: performance.now() - this.start,
      discovery: this.discovery,
      intelligence: this.intelligence,
      fireworks: {
        requestedModel: this.calls.length ? model : null,
        status: !this.calls.length
          ? "skipped"
          : completed === this.calls.length
            ? "completed"
            : "fallback",
        attempts: this.calls.length,
        completed,
        calls: this.calls,
        ms: this.calls.reduce((sum, c) => sum + c.ms, 0),
      },
    };
  }
}
