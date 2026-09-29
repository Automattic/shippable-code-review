import { z } from "zod";

// The wire contract for the agent's plan post (§4.2 shippable_post_plan) —
// the surviving half of the Zod schemas that used to validate the server's
// own Anthropic output in plan.ts. Field names match the web's ReviewPlan
// (`claims[*].evidence`, `structure` = StructureMap) so the stored JSON is
// exactly what PlanProvider consumes.

const EvidenceRefSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("description") }),
  z.object({ kind: z.literal("file"), path: z.string() }),
  z.object({ kind: z.literal("hunk"), hunkId: z.string() }),
  z.object({
    kind: z.literal("symbol"),
    name: z.string(),
    definedIn: z.string(),
  }),
]);

// §7 write-time invariant: an unbacked claim is unstorable by construction.
const TopLevelClaimSchema = z.object({
  text: z.string().min(1),
  evidence: z.array(EvidenceRefSchema).min(1),
});

// Entry-point rationales share the claim shape but not the invariant — the
// target itself is the pointer.
const EntryPointSchema = z.object({
  fileId: z.string().min(1),
  hunkId: z.string().optional(),
  reason: z.object({
    text: z.string(),
    evidence: z.array(EvidenceRefSchema),
  }),
});

const StructureMapSchema = z.object({
  files: z.array(z.unknown()),
  symbols: z.array(z.unknown()),
});

// Quiz questions ride the plan post (§12). The target is the Anchor
// vocabulary minus `origin` — the agent knows file + head-side line numbers,
// not the diff-derived origin, which the client derives at load (step-9
// plan, "wire vs domain"). No `interaction` variant: a question is a claim
// about code, never about a comment.
const QuestionTargetWireSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("changeset") }),
  z.object({ type: z.literal("file"), file: z.string().min(1) }),
  z.object({ type: z.literal("symbol"), file: z.string().min(1), symbol: z.string().min(1) }),
  z
    .object({
      type: z.literal("block"),
      file: z.string().min(1),
      lo: z.number().int().min(1),
      hi: z.number().int().min(1),
    })
    .refine((b) => b.lo <= b.hi, { message: "block lo must be ≤ hi" }),
]);

export const QuestionWireSchema = z.object({
  id: z.string().min(1),
  type: z.enum(["q1", "q2", "q3"]),
  target: QuestionTargetWireSchema,
  prompt: z.string().min(1),
  expectedAnswer: z.string().min(1),
});

export type QuestionTargetWire = z.infer<typeof QuestionTargetWireSchema>;
export type QuestionWire = z.infer<typeof QuestionWireSchema>;

export const PostPlanSchema = z.object({
  changesetId: z.string().min(1),
  headline: z.string().min(1),
  structure: StructureMapSchema,
  claims: z.array(TopLevelClaimSchema),
  entryPoints: z.array(EntryPointSchema),
  // Omitted: the previous quiz stays. []: the agent cleared it. Ids are
  // only unique within one post, so uniqueness is checked here.
  questions: z
    .array(QuestionWireSchema)
    .optional()
    .refine((qs) => !qs || new Set(qs.map((q) => q.id)).size === qs.length, {
      message: "question ids must be unique within a plan",
    }),
});

export type PostPlanBody = z.infer<typeof PostPlanSchema>;
