import { flow, task, type FlowContext, type TaskContext } from "@renderinc/sdk/workflows";

const createGreeting = task(
  { name: "createGreeting" },
  function createGreeting(_ctx: TaskContext, itemCount: number): string {
    return `Processed ${itemCount} items.`;
  },
);

const workflowTour = flow(
  { name: "workflowTour" },
  async function workflowTour(ctx: FlowContext, itemCount: number): Promise<string> {
    const validatedItemCount = await ctx.step(
      "validateItemCount",
      (count: number) => {
        if (!Number.isSafeInteger(count) || count < 0) {
          throw new Error("Item count must be a non-negative integer.");
        }
        return count;
      },
      [itemCount],
    );
    const summary = await ctx.invoke(createGreeting, [validatedItemCount]);

    await ctx.sleep("5s");

    return await ctx.step(
      "addCompletion",
      (message: string) => `${message} Your workflow completed successfully.`,
      [summary],
    );
  },
);

const calculateSquare = task(
  { name: "calculateSquare" },
  function calculateSquare(_ctx: TaskContext, a: number): number {
    return a * a;
  },
);

const sumSquares = flow(
  { name: "sumSquares" },
  async function sumSquares(ctx: FlowContext, a: number, b: number): Promise<number> {
    const first = await ctx.invoke(calculateSquare, [a]);
    const second = await ctx.invoke(calculateSquare, [b]);
    return first + second;
  },
);

task(
  {
    name: "flipCoin",
    retry: {
      maxRetries: 3,
      waitDurationMs: 1000,
      backoffScaling: 1.5,
    },
  },
  function flipCoin(_ctx: TaskContext): string {
    if (Math.random() < 0.5) {
      throw new Error("Flipped tails! Retrying.");
    }
    return "Flipped heads!";
  },
);
