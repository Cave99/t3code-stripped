/**
 * CopilotDriver — `ProviderDriver` for GitHub Copilot over ACP.
 *
 * Launches the locally installed official Copilot CLI (`copilot --acp`); no
 * registry lookup or package download. Readiness is `copilot --version`; a
 * cached disposable ACP session then reads sign-in, models, session options,
 * and slash commands. Live sessions republish models and commands as Copilot
 * advertises them.
 *
 * @module provider/Drivers/CopilotDriver
 */
import {
  CopilotSettings,
  ProviderDriverKind,
  TextGenerationError,
  type ServerProvider,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/unstable/process";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import {
  COPILOT_PROVIDER,
  createCopilotAdapterV2,
  type CopilotAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/CopilotAdapterV2.ts";
import { expandHomePath } from "../../pathExpansion.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type { TextGeneration } from "../../textGeneration/TextGeneration.ts";
import { ProviderDriverError } from "../Errors.ts";
import {
  applyCopilotProbe,
  checkCopilotInstallation,
  copilotModels,
  normalizeCopilotCommands,
  normalizeCopilotLiveConfiguration,
  probeCopilotConfiguration,
  type CopilotLiveConfiguration,
} from "../Layers/CopilotProvider.ts";
import { makeManagedServerProvider } from "../makeManagedServerProvider.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "../ProviderDriver.ts";
import { mergeProviderInstanceEnvironment } from "../ProviderInstanceEnvironment.ts";
import { buildServerProvider } from "../providerSnapshot.ts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "../providerMaintenance.ts";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "../providerUpdateSettings.ts";
import { withInstanceIdentity } from "./instanceIdentity.ts";

const DRIVER_KIND: ProviderDriverKind = COPILOT_PROVIDER;
const decodeCopilotSettings = Schema.decodeSync(CopilotSettings);
// A successful discovery probe spawns a whole Copilot session, so periodic
// refreshes reuse it. Failures are never cached, so a finished sign-in shows
// on the next refresh.
const PROBE_SUCCESS_TTL_MS = 15 * 60 * 1_000;
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});
const COPILOT_DOCUMENTATION_URL = "https://github.com/github/copilot-cli";
const COPILOT_PRESENTATION = { displayName: "GitHub Copilot", showInteractionModeToggle: true };

const unsupportedTextGeneration: TextGeneration["Service"] = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "GitHub Copilot does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
  };
})();

interface CopilotLiveState {
  readonly configuration: CopilotLiveConfiguration | undefined;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand> | undefined;
}

function applyLiveState(
  provider: ServerProvider,
  live: CopilotLiveState,
  customModels: CopilotSettings["customModels"],
): ServerProvider {
  if (!provider.installed) return provider;
  return {
    ...provider,
    ...(live.configuration === undefined
      ? {}
      : { models: copilotModels(live.configuration, customModels) }),
    ...(live.slashCommands === undefined ? {} : { slashCommands: [...live.slashCommands] }),
  };
}

export type CopilotDriverEnv =
  | CopilotAdapterV2DriverEnv
  | BackgroundPolicy.BackgroundPolicy
  | ServerSettings.ServerSettingsService;

export const CopilotDriver: ProviderDriver<CopilotSettings, CopilotDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "GitHub Copilot",
    supportsMultipleInstances: true,
  },
  configSchema: CopilotSettings,
  defaultConfig: (): CopilotSettings => decodeCopilotSettings({}),
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const crypto = yield* Crypto.Crypto;
      const hostEnvironment = yield* HostProcessEnvironment;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const serverSettings = yield* ServerSettings.ServerSettingsService;
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER_KIND,
        instanceId,
      });
      const stampIdentity = withInstanceIdentity({
        instanceId,
        driverKind: DRIVER_KIND,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });
      const effectiveConfig = {
        ...config,
        enabled,
        binaryPath: expandHomePath(config.binaryPath),
      } satisfies CopilotSettings;
      const processEnvironment = mergeProviderInstanceEnvironment(environment, hostEnvironment);

      // What running sessions last advertised; overrides the discovery probe.
      const liveState = yield* Ref.make<CopilotLiveState>({
        configuration: undefined,
        slashCommands: undefined,
      });
      const liveChanges = yield* PubSub.unbounded<void>();
      const updateLiveState = (update: (state: CopilotLiveState) => CopilotLiveState) =>
        Ref.update(liveState, update).pipe(
          Effect.andThen(PubSub.publish(liveChanges, undefined)),
          Effect.asVoid,
        );

      const orchestrationAdapter = yield* createCopilotAdapterV2(
        { instanceId, displayName, accentColor, environment, enabled, config },
        {
          onAvailableCommandsUpdate: (commands) =>
            updateLiveState((state) => ({
              ...state,
              slashCommands: normalizeCopilotCommands(commands),
            })),
          onSessionConfigurationUpdate: (configOptions, modeState) =>
            updateLiveState((state) => ({
              ...state,
              configuration: normalizeCopilotLiveConfiguration(configOptions, modeState),
            })),
          // A new Copilot session starts at its own effort, not the one the composer shows.
          unsetOptionDefaults: Ref.get(liveState).pipe(
            Effect.map((state) => state.configuration?.reasoningDefaults ?? []),
          ),
        },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: "Failed to build GitHub Copilot orchestration adapter.",
              cause,
            }),
        ),
      );

      const buildSnapshot = (probe: Parameters<typeof buildServerProvider>[0]["probe"]) =>
        Effect.gen(function* () {
          const checkedAt = DateTime.formatIso(yield* DateTime.now);
          const snapshot = stampIdentity(
            buildServerProvider({
              driver: DRIVER_KIND,
              presentation: COPILOT_PRESENTATION,
              enabled: effectiveConfig.enabled,
              checkedAt,
              models: copilotModels(undefined, effectiveConfig.customModels),
              probe,
            }),
          );
          return {
            ...snapshot,
            supportsTextGeneration: false,
            // Sign-in happens in the Copilot CLI itself (`/login`), not in C3 Code.
            setup: {
              canInstall: false,
              canAuthenticate: false,
              documentationUrl: COPILOT_DOCUMENTATION_URL,
            },
          } satisfies ServerProvider;
        });

      const checkProvider = (
        effectiveConfig.enabled
          ? checkCopilotInstallation(effectiveConfig.binaryPath, processEnvironment).pipe(
              Effect.map((probe) =>
                probe.status === "ready"
                  ? { ...probe, message: "Checking GitHub Copilot sign-in and models..." }
                  : probe,
              ),
            )
          : Effect.succeed({
              installed: false,
              version: null,
              status: "warning" as const,
              auth: { status: "unknown" as const },
              message: "GitHub Copilot is disabled in C3 Code settings.",
            })
      ).pipe(
        Effect.flatMap(buildSnapshot),
        Effect.flatMap((snapshot) =>
          Ref.get(liveState).pipe(
            Effect.map((live) => applyLiveState(snapshot, live, effectiveConfig.customModels)),
          ),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

      const probeCache = yield* Ref.make<{
        readonly provider: ServerProvider;
        readonly version: string | null;
        readonly expiresAt: number;
      } | null>(null);
      const enrichCached = (base: ServerProvider) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const cached = yield* Ref.get(probeCache);
          if (cached !== null && cached.expiresAt > now && cached.version === base.version) {
            return { ...cached.provider, checkedAt: base.checkedAt };
          }
          const outcome = yield* probeCopilotConfiguration({
            binaryPath: effectiveConfig.binaryPath,
            cwd: serverConfig.cwd,
            environment: processEnvironment,
          }).pipe(
            Effect.result,
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(Crypto.Crypto, crypto),
          );
          const enriched = applyCopilotProbe(base, outcome, effectiveConfig.customModels);
          yield* Ref.set(
            probeCache,
            enriched.status === "ready"
              ? { provider: enriched, version: base.version, expiresAt: now + PROBE_SUCCESS_TTL_MS }
              : null,
          );
          return enriched;
        });

      const snapshotSettings = makeProviderSnapshotSettingsSource(effectiveConfig, serverSettings);
      const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CopilotSettings>>({
        resolveMaintenance: () => Effect.succeed(MAINTENANCE),
        getSettings: snapshotSettings.getSettings,
        streamSettings: snapshotSettings.streamSettings,
        haveSettingsChanged: haveProviderSnapshotSettingsChanged,
        initialSnapshot: () => checkProvider,
        checkProvider,
        enrichSnapshot: ({ snapshot, getSnapshot, publishSnapshot }) => {
          if (!snapshot.installed || snapshot.status !== "ready") return Effect.void;
          const withLive = (provider: ServerProvider) =>
            Ref.get(liveState).pipe(
              Effect.map((live) => applyLiveState(provider, live, effectiveConfig.customModels)),
            );
          const publishEnrichment = enrichCached(snapshot).pipe(
            Effect.flatMap(withLive),
            Effect.flatMap(publishSnapshot),
          );
          const publishLiveChanges = Stream.fromPubSub(liveChanges).pipe(
            Stream.runForEach(() =>
              getSnapshot.pipe(Effect.flatMap(withLive), Effect.flatMap(publishSnapshot)),
            ),
          );
          return Effect.all([publishEnrichment, publishLiveChanges], {
            concurrency: "unbounded",
            discard: true,
          });
        },
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: "Failed to build the GitHub Copilot provider snapshot.",
              cause,
            }),
        ),
      );

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        invalidateCaches: Ref.set(probeCache, null),
        orchestrationAdapter,
        textGeneration: unsupportedTextGeneration,
      } satisfies ProviderInstance;
    }),
};
