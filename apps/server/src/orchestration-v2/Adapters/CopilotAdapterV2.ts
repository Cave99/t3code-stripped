/**
 * GitHub Copilot orchestration adapter: the generic ACP adapter launched as
 * `<binaryPath> --acp` from the locally installed official Copilot CLI, with
 * the Copilot hooks from `CopilotAcp.ts`.
 *
 * @module orchestration-v2/Adapters/CopilotAdapterV2
 */
import { type CopilotSettings, ProviderDriverKind } from "@t3tools/contracts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { ChildProcessSpawner } from "effect/unstable/process";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "../../pathExpansion.ts";
import { makeAcpNativeLoggerFactory } from "../../provider/acp/AcpNativeLogging.ts";
import * as AcpSessionRuntime from "../../provider/acp/AcpSessionRuntime.ts";
import * as ProviderEventLoggers from "../../provider/Layers/ProviderEventLoggers.ts";
import { mergeProviderInstanceEnvironment } from "../../provider/ProviderInstanceEnvironment.ts";
import * as IdAllocator from "../IdAllocator.ts";
import * as ProviderContinuationRequests from "../ProviderContinuationRequests.ts";
import { makeProviderFailure } from "../ProviderFailure.ts";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriverCreateInput,
} from "../ProviderAdapterDriver.ts";
import {
  AcpProviderCapabilitiesV2,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2Options,
  type AcpAdapterV2RuntimeInput,
} from "./AcpAdapterV2.ts";
import {
  copilotClientCapabilitiesMeta,
  extractCopilotSubagentUpdate,
  isCopilotLostSessionError,
  makeCopilotSubagentRouting,
} from "./CopilotAcp.ts";

export const COPILOT_PROVIDER = ProviderDriverKind.make("copilot");
/** Copilot's ACP server mode. The binary path is the only user-facing knob. */
export const COPILOT_ACP_ARGS: ReadonlyArray<string> = ["--acp"];

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

/** Cancelling a Copilot prompt also kills the background agents it started. */
const CopilotProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  turns: { ...AcpProviderCapabilitiesV2.turns, supportsSteeringByInterruptRestart: false },
};

function copilotPromptFailure(cause: unknown) {
  return makeProviderFailure({
    cause,
    class: "provider_error",
    ...(isAcpRequestError(cause) ? { message: cause.errorMessage, code: String(cause.code) } : {}),
  });
}

/** Live session state the driver folds into its provider snapshot. */
export type CopilotLiveStateHooks = Pick<
  AcpAdapterV2Flavor,
  "onAvailableCommandsUpdate" | "onSessionConfigurationUpdate" | "unsetOptionDefaults"
>;

export interface CopilotAdapterV2Options extends Omit<AcpAdapterV2Options, "flavor"> {
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly liveState?: CopilotLiveStateHooks;
  readonly makeRuntime?: AcpAdapterV2Flavor["makeRuntime"];
}

function makeCopilotRuntime(options: CopilotAdapterV2Options) {
  return (
    input: AcpAdapterV2RuntimeInput,
  ): Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    Crypto.Crypto | Scope.Scope
  > =>
    Effect.gen(function* () {
      const { processEnvironment, ...runtimeInput } = input;
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          spawn: {
            command: options.binaryPath,
            args: COPILOT_ACP_ARGS,
            env: { ...options.environment, ...processEnvironment },
          },
        }).pipe(
          Layer.provide(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, options.childProcessSpawner),
          ),
        ),
      );
      return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
    });
}

export function makeCopilotAdapterV2(options: CopilotAdapterV2Options) {
  const {
    binaryPath: _binaryPath,
    environment: _environment,
    liveState,
    ...adapterOptions
  } = options;
  const routing = makeCopilotSubagentRouting();
  const flavor: AcpAdapterV2Flavor = {
    driver: COPILOT_PROVIDER,
    capabilities: CopilotProviderCapabilitiesV2,
    promptFailure: copilotPromptFailure,
    clientCapabilitiesMeta: copilotClientCapabilitiesMeta,
    registerExtensions: routing.registerExtensions,
    normalizeSessionUpdate: routing.normalizeSessionUpdate,
    extractSubagentUpdate: extractCopilotSubagentUpdate,
    restartRuntimeAfterPromptError: isCopilotLostSessionError,
    // A finished background agent wakes the root after assistant.idle settled the run.
    enablePostSettleContinuation: true,
    // session/new reports a built-in default, not the model Copilot runs (github/copilot-cli#5363).
    alwaysSetModel: true,
    makeRuntime: options.makeRuntime ?? makeCopilotRuntime(options),
    ...liveState,
  };
  return makeAcpAdapterV2({ ...adapterOptions, flavor });
}

export type CopilotAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig;

export const createCopilotAdapterV2 = Effect.fn("CopilotAdapterV2Driver.create")(
  function* (
    input: ProviderAdapterDriverCreateInput<CopilotSettings>,
    liveState?: CopilotLiveStateHooks,
  ) {
    const hostEnvironment = yield* HostProcessEnvironment;
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* Crypto.Crypto;
    const fileSystem = yield* FileSystem.FileSystem;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
    return makeCopilotAdapterV2({
      instanceId: input.instanceId,
      binaryPath: expandHomePath(input.config.binaryPath),
      environment: mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
      childProcessSpawner,
      crypto,
      fileSystem,
      idAllocator,
      serverConfig,
      continuationRequests,
      ...(liveState === undefined ? {} : { liveState }),
      nativeLogging: (threadId) =>
        makeNativeLogger({
          nativeEventLogger: providerEventLoggers.native,
          provider: COPILOT_PROVIDER,
          threadId,
        }),
    });
  },
  (effect, input, _liveState) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: COPILOT_PROVIDER,
            instanceId: input.instanceId,
            detail: "Failed to create GitHub Copilot adapter.",
            cause,
          }),
      ),
    ),
);
