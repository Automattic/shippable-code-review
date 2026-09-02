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

export const PostPlanSchema = z.object({
  changesetId: z.string().min(1),
  headline: z.string().min(1),
  structure: StructureMapSchema,
  claims: z.array(TopLevelClaimSchema),
  entryPoints: z.array(EntryPointSchema),
});

export type PostPlanBody = z.infer<typeof PostPlanSchema>;
