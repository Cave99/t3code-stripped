// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import { afterAll } from "vite-plus/test";

import {
  applyCopilotProbe,
  checkCopilotInstallation,
  COPILOT_SIGN_IN_MESSAGE,
  copilotModels,
  CopilotProbeError,
  normalizeCopilotCommands,
  normalizeCopilotLiveConfiguration,
  probeCopilotConfiguration,
} from "./CopilotProvider.ts";

const mockAgentPath = NodePath.resolve(import.meta.dirname, "../../../scripts/acp-mock-agent.ts");

const shimDirectories: Array<string> = [];
afterAll(() => {
  for (const directory of shimDirectories)
    NodeFS.rmSync(directory, { recursive: true, force: true });
});

/** A `copilot` stand-in: answers `--version`, otherwise serves ACP from the mock agent. */
function makeCopilotShim(): string {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "c3-copilot-shim-"));
  shimDirectories.push(directory);
  const shim = NodePath.join(directory, "copilot");
  NodeFS.writeFileSync(
    shim,
    [
      "#!/bin/sh",
      'if [ "$1" = "--version" ]; then echo "GitHub Copilot CLI 1.0.123"; exit 0; fi',
      `exec "${process.execPath}" "${mockAgentPath}"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return shim;
}

const baseSnapshot: ServerProvider = {
  instanceId: ProviderInstanceId.make("copilot"),
  driver: ProviderDriverKind.make("copilot"),
  enabled: true,
  installed: true,
  version: "1.0.123",
  status: "ready",
  auth: { status: "unknown" },
  checkedAt: "2026-12-10T00:00:00.000Z",
  message: "Checking GitHub Copilot sign-in and models...",
  models: [],
  slashCommands: [],
  skills: [],
};

describe("normalizeCopilotLiveConfiguration", () => {
  it("reads models from the model option and the reasoning default a new session runs at", () => {
    const configuration = normalizeCopilotLiveConfiguration(
      [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "claude-sonnet-5.5",
          options: [
            { value: "gpt-5.5", name: "GPT-5.5" },
            { value: "claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
            { value: "gpt-5.5", name: "Duplicate" },
          ],
        },
        {
          id: "effort",
          name: "Reasoning effort",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
            { value: "high", name: "High" },
          ],
        },
      ],
      undefined,
    );
    assert.deepEqual(configuration.models, [
      { id: "gpt-5.5", name: "GPT-5.5" },
      { id: "claude-sonnet-5.5", name: "Claude Sonnet 5.5" },
    ]);
    assert.equal(configuration.currentModelId, "claude-sonnet-5.5");
    assert.deepEqual(configuration.reasoningDefaults, [{ id: "effort", value: "medium" }]);

    const models = copilotModels(configuration, ["my-custom-model"]);
    assert.deepEqual(
      models.map((model) => [model.slug, model.isDefault ?? false, model.isCustom]),
      [
        ["gpt-5.5", false, false],
        ["claude-sonnet-5.5", true, false],
        ["my-custom-model", false, true],
      ],
    );
    assert.deepEqual(
      models[0]?.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id),
      ["effort"],
    );
  });

  it("offers a single default model before discovery", () => {
    assert.deepEqual(
      copilotModels(undefined, []).map((model) => model.slug),
      ["default"],
    );
  });
});

describe("normalizeCopilotCommands", () => {
  it("dedupes commands case-insensitively and keeps input hints", () => {
    assert.deepEqual(
      normalizeCopilotCommands([
        {
          name: "review",
          description: "Review changes",
          input: { type: "text", hint: "focus" },
        },
        { name: "Review", description: "Duplicate" },
        { name: " padded", description: "Rejected" },
      ]),
      [{ name: "review", description: "Review changes", input: { hint: "focus" } }],
    );
  });
});

describe("applyCopilotProbe", () => {
  it("marks a refused sign-in unauthenticated and keeps the CLI installed", () => {
    const snapshot = applyCopilotProbe(
      baseSnapshot,
      Result.fail(
        new CopilotProbeError({
          reason: "authentication_failed",
          message: COPILOT_SIGN_IN_MESSAGE,
        }),
      ),
      [],
    );
    assert.equal(snapshot.installed, true);
    assert.equal(snapshot.status, "warning");
    assert.equal(snapshot.auth.status, "unauthenticated");
    assert.equal(snapshot.message, COPILOT_SIGN_IN_MESSAGE);
  });
});

describe.skipIf(HostProcessPlatform.defaultValue() === "win32")("Copilot CLI probes", () => {
  it.effect("reads the version without starting an ACP session", () =>
    Effect.gen(function* () {
      const result = yield* checkCopilotInstallation(makeCopilotShim(), process.env);
      assert.deepEqual(result, {
        installed: true,
        version: "1.0.123",
        status: "ready",
        auth: { status: "unknown" },
      });
      const missing = yield* checkCopilotInstallation(
        NodePath.join(NodeOS.tmpdir(), "c3-no-such-copilot", "copilot"),
        process.env,
      );
      assert.equal(missing.installed, false);
      assert.equal(missing.status, "error");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("discovers models and commands from a disposable `copilot --acp` session", () =>
    Effect.gen(function* () {
      const result = yield* probeCopilotConfiguration({
        binaryPath: makeCopilotShim(),
        cwd: process.cwd(),
        environment: { ...process.env, T3_ACP_COMMAND_ADVERTISEMENT_DELAY_MS: "0" },
      });
      assert.isTrue(result.configuration.models.some((model) => model.id === "composer-2"));
      assert.equal(result.configuration.currentModelId, "default");
      assert.deepEqual(
        result.slashCommands.map((command) => command.name),
        ["review", "$workspace-skill"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("classifies a refused session as a missing sign-in", () =>
    Effect.gen(function* () {
      const error = yield* probeCopilotConfiguration({
        binaryPath: makeCopilotShim(),
        cwd: process.cwd(),
        environment: { ...process.env, T3_ACP_REQUIRE_AUTH: "1" },
      }).pipe(Effect.flip);
      assert.equal(error.reason, "authentication_failed");
      assert.equal(error.message, COPILOT_SIGN_IN_MESSAGE);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
