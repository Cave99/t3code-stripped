import { assert, describe, it } from "vite-plus/test";
import * as EffectAcpErrors from "effect-acp/errors";

import { isCopilotLostSessionError } from "./CopilotAcp.ts";

const promptError = (input: { readonly errorMessage: string; readonly data?: unknown }) =>
  new EffectAcpErrors.AcpRequestError({
    code: -32603,
    method: "session/prompt",
    errorMessage: input.errorMessage,
    ...(input.data === undefined ? {} : { data: input.data }),
  });

describe("isCopilotLostSessionError", () => {
  it("recognizes a lost session in the message or in data.details", () => {
    assert.isTrue(
      isCopilotLostSessionError(
        promptError({
          errorMessage: "session event delivery failed: session not found: abc",
        }),
      ),
    );
    assert.isTrue(
      isCopilotLostSessionError(
        promptError({
          errorMessage: "Internal error",
          data: {
            details:
              "session lock unavailable during is_session_generation_current: acquisition timed out",
          },
        }),
      ),
    );
  });

  it("leaves other prompt failures alone", () => {
    assert.isFalse(isCopilotLostSessionError(promptError({ errorMessage: "rate limited" })));
    assert.isFalse(
      isCopilotLostSessionError(
        new EffectAcpErrors.AcpRequestError({
          code: -32603,
          method: "session/new",
          errorMessage: "session event delivery failed: session not found: abc",
        }),
      ),
    );
    assert.isFalse(isCopilotLostSessionError(new Error("session not found")));
  });
});
