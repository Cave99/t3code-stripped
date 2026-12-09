/**
 * GitHub Copilot provider status: a cheap `copilot --version` readiness check,
 * then a disposable `copilot --acp` session that reads authentication, models,
 * session options, and slash commands. Live sessions refresh the same data
 * through `normalizeCopilotLiveConfiguration` / `normalizeCopilotCommands`.
 *
 * @module provider/Layers/CopilotProvider
 */
import type {
  ProviderOptionSelection,
  ServerProvider,
  ServerProviderModel,
  ServerProviderSlashCommand,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Crypto from "effect/Crypto";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import type * as EffectAcpSchema from "effect-acp/compat";
import type * as EffectAcpErrors from "effect-acp/errors";

import { COPILOT_ACP_ARGS } from "../../orchestration-v2/Adapters/CopilotAdapterV2.ts";
import { parseSessionModeState, type AcpSessionModeState } from "../acp/AcpRuntimeModel.ts";
import { acpProviderOptionDescriptors } from "../acp/AcpSessionConfig.ts";
import * as AcpSessionRuntime from "../acp/AcpSessionRuntime.ts";
import {
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  spawnAndCollect,
  type ProviderProbeResult,
} from "../providerSnapshot.ts";

const MAX_MODELS = 256;
const MAX_COMMANDS = 128;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 160;
const MAX_DESCRIPTION_LENGTH = 1_024;
// Covers a cold Copilot start plus ACP initialize and session/new.
const PROBE_TIMEOUT_SECONDS = 60;
const COMMAND_ADVERTISEMENT_GRACE = "500 millis";

export const COPILOT_SIGN_IN_MESSAGE =
  "GitHub Copilot is not signed in. Run `copilot` in a terminal and sign in with /login, then refresh.";

const EMPTY_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });

const boundedText = (value: string | null | undefined, maximumLength: number): string =>
  (value ?? "").trim().slice(0, maximumLength);

const boundedOpaqueValue = (value: string, maximumLength: number): string | undefined =>
  value.length > 0 && value === value.trim() && value.length <= maximumLength ? value : undefined;

export interface CopilotLiveConfiguration {
  readonly models: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly currentModelId: string | null;
  readonly optionDescriptors: ReturnType<typeof acpProviderOptionDescriptors>;
  /** The effort a fresh session runs at, so an unset composer option shows the truth. */
  readonly reasoningDefaults: ReadonlyArray<ProviderOptionSelection>;
}

/** Normalizes Copilot's session config options into models and option descriptors. */
export function normalizeCopilotLiveConfiguration(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  modeState: AcpSessionModeState | undefined,
): CopilotLiveConfiguration {
  const modelOption = configOptions.find(
    (option) => option.category === "model" && option.type === "select",
  );
  const seen = new Set<string>();
  const models: Array<{ id: string; name: string }> = [];
  if (modelOption?.type === "select") {
    for (const candidate of modelOption.options.flatMap((entry) =>
      "value" in entry ? [entry] : entry.options,
    )) {
      const id = boundedOpaqueValue(candidate.value, MAX_ID_LENGTH);
      if (id === undefined || seen.has(id)) continue;
      seen.add(id);
      models.push({ id, name: boundedText(candidate.name, MAX_NAME_LENGTH) || id });
      if (models.length === MAX_MODELS) break;
    }
  }
  const currentModelId =
    modelOption?.type === "select" && seen.has(modelOption.currentValue)
      ? modelOption.currentValue
      : null;
  const optionDescriptors = acpProviderOptionDescriptors({ configOptions, modeState });
  const reasoningIds = new Set(
    configOptions.flatMap((option) => (option.category === "thought_level" ? [option.id] : [])),
  );
  return {
    models,
    currentModelId,
    optionDescriptors,
    reasoningDefaults: optionDescriptors.flatMap((descriptor) =>
      descriptor.type === "select" &&
      reasoningIds.has(descriptor.id) &&
      descriptor.currentValue !== undefined
        ? [{ id: descriptor.id, value: descriptor.currentValue }]
        : [],
    ),
  };
}

/** Bounds Copilot's advertised commands for the composer's `/` menu. */
export function normalizeCopilotCommands(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const seen = new Set<string>();
  const slashCommands: Array<ServerProviderSlashCommand> = [];
  for (const command of commands) {
    const name = boundedOpaqueValue(command.name, MAX_ID_LENGTH);
    if (name === undefined || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const description = boundedText(command.description, MAX_DESCRIPTION_LENGTH);
    const hint = command.input ? boundedText(command.input.hint, MAX_DESCRIPTION_LENGTH) : "";
    slashCommands.push({
      name,
      ...(description ? { description } : {}),
      ...(hint ? { input: { hint } } : {}),
    });
    if (slashCommands.length === MAX_COMMANDS) break;
  }
  return slashCommands;
}

/** Models for the picker: the live catalog, or a single "Default" before discovery. */
export function copilotModels(
  configuration: CopilotLiveConfiguration | undefined,
  customModels: Parameters<typeof providerModelsFromSettings>[1],
): ReadonlyArray<ServerProviderModel> {
  const capabilities =
    configuration === undefined || configuration.optionDescriptors.length === 0
      ? EMPTY_CAPABILITIES
      : createModelCapabilities({ optionDescriptors: configuration.optionDescriptors });
  const discovered = configuration?.models ?? [];
  const builtIn: ReadonlyArray<ServerProviderModel> =
    discovered.length === 0
      ? [{ slug: "default", name: "Default", isCustom: false, isDefault: true, capabilities }]
      : discovered.map((model) => ({
          slug: model.id,
          name: model.name,
          isCustom: false,
          ...(model.id === configuration?.currentModelId ? { isDefault: true } : {}),
          capabilities,
        }));
  return providerModelsFromSettings(builtIn, customModels, capabilities);
}

export class CopilotProbeError extends Data.TaggedError("CopilotProbeError")<{
  readonly reason: "authentication_failed" | "probe_failed";
  readonly message: string;
  readonly cause?: unknown;
}> {}

function copilotProbeFailure(error: EffectAcpErrors.AcpError): CopilotProbeError {
  const detail = error._tag === "AcpTransportError" && error.detail ? error.detail : error.message;
  const authenticationFailed =
    (error._tag === "AcpRequestError" && error.code === -32000) ||
    /\b(?:authenticat(?:e|ed|es|ing|ion)|credentials?|log(?:[\s-]+)?in)\b/iu.test(detail);
  return new CopilotProbeError({
    reason: authenticationFailed ? "authentication_failed" : "probe_failed",
    message: authenticationFailed
      ? COPILOT_SIGN_IN_MESSAGE
      : "GitHub Copilot could not create a test session.",
    cause: error,
  });
}

export interface CopilotProbeResult {
  readonly configuration: CopilotLiveConfiguration;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
}

/** Starts and disposes one `copilot --acp` session to read auth, models, and commands. */
export const probeCopilotConfiguration = Effect.fn("CopilotProvider.probeConfiguration")(
  function* (input: {
    readonly binaryPath: string;
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
  }): Effect.fn.Return<
    CopilotProbeResult,
    CopilotProbeError,
    ChildProcessSpawner.ChildProcessSpawner | Crypto.Crypto
  > {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* Crypto.Crypto;
    return yield* Effect.gen(function* () {
      const runtimeContext = yield* Layer.build(
        AcpSessionRuntime.layer({
          spawn: { command: input.binaryPath, args: COPILOT_ACP_ARGS, env: input.environment },
          cwd: input.cwd,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "t3-code-provider-test", version: "0.0.0" },
          authenticateOnAuthRequired: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
              Layer.succeed(Crypto.Crypto, crypto),
            ),
          ),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(runtimeContext),
      );
      const commandsRef = yield* Ref.make<ReadonlyArray<ServerProviderSlashCommand>>([]);
      const commandsAdvertised = yield* Deferred.make<void>();
      yield* runtime.handleSessionUpdate(({ update }) =>
        update.sessionUpdate === "available_commands_update"
          ? Ref.set(commandsRef, normalizeCopilotCommands(update.availableCommands)).pipe(
              Effect.andThen(Deferred.succeed(commandsAdvertised, undefined)),
              Effect.asVoid,
            )
          : Effect.void,
      );
      const started = yield* runtime.start().pipe(Effect.mapError(copilotProbeFailure));
      yield* Deferred.await(commandsAdvertised).pipe(
        Effect.timeoutOption(COMMAND_ADVERTISEMENT_GRACE),
      );
      return {
        configuration: normalizeCopilotLiveConfiguration(
          started.sessionSetupResult.configOptions ?? [],
          parseSessionModeState(started.sessionSetupResult),
        ),
        slashCommands: yield* Ref.get(commandsRef),
      };
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: `${PROBE_TIMEOUT_SECONDS} seconds`,
        orElse: () =>
          Effect.fail(
            new CopilotProbeError({
              reason: "probe_failed",
              message: `GitHub Copilot did not create a test session within ${PROBE_TIMEOUT_SECONDS} seconds. This check retries on the next refresh.`,
            }),
          ),
      }),
      Effect.mapError((error) =>
        error._tag === "CopilotProbeError" ? error : copilotProbeFailure(error),
      ),
    );
  },
);

/** `copilot --version`: is the CLI installed and runnable. Never starts an ACP session. */
export const checkCopilotInstallation = Effect.fn("CopilotProvider.checkInstallation")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<ProviderProbeResult, never, ChildProcessSpawner.ChildProcessSpawner> {
  const versionProbe = yield* Effect.gen(function* () {
    const spawnCommand = yield* resolveSpawnCommand(binaryPath, ["--version"], {
      env: environment,
    });
    return yield* spawnAndCollect(
      binaryPath,
      ChildProcess.make(spawnCommand.command, spawnCommand.args, {
        env: environment,
        shell: spawnCommand.shell,
      }),
    );
  }).pipe(Effect.timeoutOption(DEFAULT_TIMEOUT_MS), Effect.result);

  if (Result.isFailure(versionProbe)) {
    const missing = isCommandMissingCause(versionProbe.failure);
    return {
      installed: !missing,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: missing
        ? "GitHub Copilot CLI (`copilot`) was not found. Install it, or set its binary path in provider settings."
        : "Failed to run the GitHub Copilot CLI health check.",
    };
  }
  if (Option.isNone(versionProbe.success)) {
    return {
      installed: true,
      version: null,
      status: "error",
      auth: { status: "unknown" },
      message: "GitHub Copilot CLI is installed but timed out while reporting its version.",
    };
  }
  const result = versionProbe.success.value;
  const version = parseGenericCliVersion(`${result.stdout}\n${result.stderr}`);
  return result.code === 0
    ? { installed: true, version, status: "ready", auth: { status: "unknown" } }
    : {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: "GitHub Copilot CLI is installed but failed to run.",
      };
});

/** Folds a discovery probe outcome into an installed snapshot. */
export function applyCopilotProbe(
  provider: ServerProvider,
  outcome: Result.Result<CopilotProbeResult, CopilotProbeError>,
  customModels: Parameters<typeof providerModelsFromSettings>[1],
): ServerProvider {
  const { message: _readinessMessage, ...snapshot } = provider;
  if (Result.isSuccess(outcome)) {
    return {
      ...snapshot,
      status: "ready",
      // Copilot refuses session/new until the CLI is signed in.
      auth: { status: "authenticated" },
      models: copilotModels(outcome.success.configuration, customModels),
      slashCommands: [...outcome.success.slashCommands],
    };
  }
  const failure = outcome.failure;
  return {
    ...snapshot,
    // The binary runs; a real turn may still work after sign-in, so warn.
    status: "warning",
    auth: { status: failure.reason === "authentication_failed" ? "unauthenticated" : "unknown" },
    message: failure.message,
  };
}
