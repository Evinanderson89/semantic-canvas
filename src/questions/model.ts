import { z } from "zod";

const text = (max: number) => z.string().min(1).max(max);
const key = z.array(text(100)).min(1).max(40);
const person = { personId: text(500), person: text(300) };

const choiceSchema = z.object({ type: z.literal("choice"), id: text(100), source: text(500), key, metric: text(256), ...person, at: z.string().datetime(), agreed: z.boolean().default(false) }).strict();
const askSchema = z.object({ ...person, text: text(500), at: z.string().datetime(),
  /** What this person was shown, with the definition as it stood, so a later change can be told apart from a rename. */
  used: z.object({ metric: text(256), label: text(200), definition: text(20000) }).strict().nullable().default(null) }).strict();
const openSchema = z.object({ type: z.literal("question"), id: text(100), source: text(500), key, status: z.enum(["open", "answered", "dismissed"]),
  asks: z.array(askSchema).min(1).max(500), draft: text(256).nullable().default(null), answer: text(256).nullable().default(null), announced: z.boolean().default(false) }).strict();
const noticeSchema = z.object({ type: z.literal("notice"), id: text(100), source: text(500), personId: text(500), question: text(500), askedAt: z.string().datetime(), metric: text(256), label: text(200),
  outcome: z.enum(["defined", "same", "changed"]), usedLabel: text(200).nullable().default(null), at: z.string().datetime(), read: z.boolean().default(false) }).strict();
export const questionRecordSchema = z.discriminatedUnion("type", [choiceSchema, openSchema, noticeSchema]);
export type QuestionRecord = z.infer<typeof questionRecordSchema>;
export type ChoiceRecord = z.infer<typeof choiceSchema>;
export type OpenQuestion = z.infer<typeof openSchema>;
export type QuestionNotice = z.infer<typeof noticeSchema>;
export type Ask = z.infer<typeof askSchema>;

export const askers = (q: Pick<OpenQuestion, "asks">) => new Set(q.asks.map((a) => a.personId)).size;
/** Distinct people asking before administrators are told. */
export const REPEAT_ASKERS = 3;
