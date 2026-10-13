/**
 * The Anthropic Message Batches adapter behind `VerificationClient`.
 *
 * It is a separate file so `lib/pipeline/verification.ts` — the part with the prompt, the schema and
 * the database writes — can be exercised end to end with a fake client, no key and no network. That
 * is what keeps the test suite free of live API dependencies.
 *
 * Reading results: the SDK streams the `.jsonl` result file, and entries come back in any order, so
 * every entry is keyed by its `custom_id` (the match id). A request that errored, expired or was
 * cancelled yields a null verdict rather than a guess.
 */
import Anthropic from "@anthropic-ai/sdk";
import {
  DEFAULT_VERIFICATION_MODEL,
  type BatchRequest,
  type BatchResultEntry,
  type BatchStatus,
  type VerificationClient,
  type Verdict,
} from "@/lib/pipeline/verification";

const VERDICTS: readonly Verdict[] = ["qualified", "not_qualified", "uncertain"];

function parseToolInput(value: unknown): BatchResultEntry["toolInput"] {
  if (typeof value !== "object" || value === null) return null;
  const input = value as Record<string, unknown>;
  const verdict = input.verdict;
  const confidence = input.confidence;
  const rationale = input.rationale;
  if (typeof verdict !== "string" || !VERDICTS.includes(verdict as Verdict)) return null;
  if (typeof rationale !== "string" || rationale.trim() === "") return null;
  return {
    verdict: verdict as Verdict,
    // `strict: true` validates the schema, but a truncated or refused response still has to be caught.
    confidence: typeof confidence === "number" ? confidence : 0,
    rationale,
  };
}

export interface AnthropicVerificationOptions {
  client?: Anthropic;
  model?: string;
}

export function createAnthropicVerificationClient(options: AnthropicVerificationOptions = {}): VerificationClient {
  const client = options.client ?? new Anthropic();
  const model = options.model ?? process.env.VERIFICATION_MODEL ?? DEFAULT_VERIFICATION_MODEL;

  return {
    model,

    async createBatch(requests: BatchRequest[]): Promise<BatchStatus> {
      const batch = await client.messages.batches.create({
        requests: requests as unknown as Anthropic.Messages.BatchCreateParams["requests"],
      });
      return { id: batch.id, processingStatus: batch.processing_status };
    },

    async retrieveBatch(batchId: string): Promise<BatchStatus> {
      const batch = await client.messages.batches.retrieve(batchId);
      return { id: batch.id, processingStatus: batch.processing_status };
    },

    async batchResults(batchId: string): Promise<BatchResultEntry[]> {
      const entries: BatchResultEntry[] = [];
      for await (const entry of await client.messages.batches.results(batchId)) {
        const result = entry.result;
        if (result.type !== "succeeded") {
          entries.push({
            customId: entry.custom_id,
            toolInput: null,
            error: result.type,
            inputTokens: null,
            outputTokens: null,
          });
          continue;
        }
        const message = result.message;
        const toolUse = message.content.find((block) => block.type === "tool_use");
        const parsed = toolUse && toolUse.type === "tool_use" ? parseToolInput(toolUse.input) : null;
        entries.push({
          customId: entry.custom_id,
          toolInput: parsed,
          // A refusal or a truncation is a failed verification, not a verdict.
          error: parsed === null ? (message.stop_reason ?? "no_tool_use") : null,
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
        });
      }
      return entries;
    },
  };
}
