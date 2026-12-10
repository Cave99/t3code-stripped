import type { ProviderAdapterV2TurnInput } from "../ProviderAdapter.ts";

// Accepting a suggestion inserts only text, so repeating this prompt drops its attachments.
export function repeatsAttachmentPrompt(
  turn: Pick<ProviderAdapterV2TurnInput, "message">,
  suggestion: string,
): boolean {
  return (
    turn.message.attachments.length > 0 &&
    turn.message.text.trim().toLowerCase() === suggestion.toLowerCase()
  );
}
