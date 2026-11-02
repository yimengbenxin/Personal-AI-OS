import type { Pool } from "pg";

import {
  createProductionAuthorityFactory,
  type ProductionAuthorityFactoryOptions,
  type ProductionAuthorityFactoryResult,
} from "../../realtime-core/src/production-authority-factory.ts";
import {
  createProductionStructuralEquality,
  type ProductionPortRegistration,
  type ProductionReadiness,
  type ProductionReadinessDescriptor,
} from "../../realtime-core/src/production-owner-ports.ts";
import type {
  ActivityAcceptancePort,
  LeasePolicyPort,
  OpaqueEqualityPort,
  RealtimeClockPort,
  RealtimeIdentityPort,
  TransportDisconnectionPort,
} from "../../realtime-core/src/ports.ts";
import {
  createProductionRealtimeIdentityPort,
} from "./realtime-identity-issuer.ts";
import {
  createRealtimeAuthorityRepository,
  type RealtimeAuthorityRepository,
} from "./realtime-authority-repository.ts";
import type {
  JsonRecord,
  RealtimeExternalEffectClaim,
  RealtimeExternalEffectCoordinatorPort,
} from "./realtime-external-effect-coordinator.ts";

export interface RealtimePublicControlT02HandoffOutputFencePort {
  readonly claim: (input: {
    readonly idempotencyContext: JsonRecord;
    readonly fingerprint: string;
    readonly request: JsonRecord;
    readonly wireRequest?: JsonRecord;
  }) => Promise<RealtimeExternalEffectClaim>;
  readonly suppressAndClose: (input: {
    readonly request: unknown;
    readonly fingerprint: string;
    readonly authorityResult: unknown;
    readonly previousBinding?: unknown;
  }) => Promise<unknown>;
  readonly commit: RealtimeExternalEffectCoordinatorPort["commit"];
  readonly release: RealtimeExternalEffectCoordinatorPort["release"];
  readonly close: RealtimeExternalEffectCoordinatorPort["close"];
}

/** The only inputs needed to compose the T02-owned public-control authority. */
export interface RealtimePublicControlT02OwnerBundleInput {
  readonly pool: Pool;
  readonly postgresReadiness: ProductionReadinessDescriptor;
  readonly clock: ProductionPortRegistration<RealtimeClockPort>;
  readonly t03: {
    readonly policy: ProductionPortRegistration<LeasePolicyPort>;
    readonly bindCurrentBinding: (
      reader: ProductionAuthorityFactoryResult["readCurrentBinding"],
    ) => void | Promise<void>;
  };
  readonly activityAcceptance: ProductionPortRegistration<ActivityAcceptancePort>;
  readonly transportDisconnection: ProductionPortRegistration<TransportDisconnectionPort>;
  readonly externalEffectCoordinator: RealtimeExternalEffectCoordinatorPort;
}

/**
 * The composed authority and its exact concrete data-port aliases.  The pool
 * is borrowed from the caller and is deliberately absent from this close
 * surface.
 */
export interface RealtimePublicControlT02OwnerBundle {
  readonly authority: ProductionAuthorityFactoryResult;
  readonly service: ProductionAuthorityFactoryResult["service"];
  readonly projection: ProductionAuthorityFactoryResult["projection"];
  readonly readCurrentBinding: ProductionAuthorityFactoryResult["readCurrentBinding"];
  readonly dataPorts: Readonly<{
    readonly repository: RealtimeAuthorityRepository;
    readonly identity: RealtimeIdentityPort;
    readonly clock: RealtimeClockPort;
    readonly equality: OpaqueEqualityPort;
  }>;
  readonly issuerReadiness: ProductionReadinessDescriptor;
  readonly externalEffectCoordinator: RealtimeExternalEffectCoordinatorPort;
  readonly handoffOutputFence: RealtimePublicControlT02HandoffOutputFencePort;
  readonly readiness: ProductionReadiness;
  readonly assertReady: ProductionAuthorityFactoryResult["assertReady"];
  readonly close: ProductionAuthorityFactoryResult["close"];
}

function probe(readiness: ProductionReadinessDescriptor): boolean {
  try {
    return readiness.isReady() === true;
  } catch {
    return false;
  }
}

function handoffOutputFence(
  coordinator: RealtimeExternalEffectCoordinatorPort,
): RealtimePublicControlT02HandoffOutputFencePort {
  return Object.freeze({
    claim: (input: Parameters<RealtimePublicControlT02HandoffOutputFencePort["claim"]>[0]) =>
      coordinator.claim(input),
    suppressAndClose: (input: Parameters<RealtimePublicControlT02HandoffOutputFencePort["suppressAndClose"]>[0]) =>
      coordinator.suppressAndClose(input),
    commit: (input: Parameters<RealtimePublicControlT02HandoffOutputFencePort["commit"]>[0]) =>
      coordinator.commit(input),
    release: (input: Parameters<RealtimePublicControlT02HandoffOutputFencePort["release"]>[0]) =>
      coordinator.release(input),
    close: () => coordinator.close(),
  });
}

/**
 * Compose the T02 repository, identity issuer, and structural equality with
 * the existing T11B production factory.  T03 binding is the final composition
 * step and may become ready after this function returns.
 */
export async function createRealtimePublicControlT02OwnerBundle(
  input: RealtimePublicControlT02OwnerBundleInput,
): Promise<RealtimePublicControlT02OwnerBundle> {
  const { pool, postgresReadiness, clock: clockRegistration, t03, externalEffectCoordinator } = input;
  const outputFence = handoffOutputFence(externalEffectCoordinator);

  const repository = createRealtimeAuthorityRepository(pool);
  const identity = createProductionRealtimeIdentityPort({ clock: clockRegistration.port });
  const equality = createProductionStructuralEquality();
  const issuerReadiness: ProductionReadinessDescriptor = Object.freeze({
    owner: "T02",
    environment: "production",
    isReady: () => probe(postgresReadiness) && probe(clockRegistration.readiness),
  });

  const authorityOptions: ProductionAuthorityFactoryOptions = {
    repository: Object.freeze({
      port: repository,
      readiness: postgresReadiness,
    }),
    identity: Object.freeze({ port: identity, readiness: issuerReadiness }),
    clock: clockRegistration,
    equality: Object.freeze({
      port: equality,
      readiness: Object.freeze({ owner: "T11B", environment: "production" as const, isReady: () => true }),
    }),
    policy: t03.policy,
    activityAcceptance: input.activityAcceptance,
    transportDisconnection: input.transportDisconnection,
  };

  let authority: ProductionAuthorityFactoryResult | undefined;
  try {
    authority = createProductionAuthorityFactory(authorityOptions);
    await t03.bindCurrentBinding(authority.readCurrentBinding);
  } catch (error) {
    if (authority !== undefined) {
      try {
        await authority.close();
      } catch {
        // Preserve the binding or construction failure as the public error.
      }
    }
    try {
      await externalEffectCoordinator.close();
    } catch {
      // Preserve the binding or construction failure as the public error.
    }
    throw error;
  }

  let closeFlight: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closeFlight !== undefined) return closeFlight;
    closeFlight = (async () => {
      const results = await Promise.allSettled([authority.close(), externalEffectCoordinator.close()]);
      if (results.some((result) => result.status === "rejected")) {
        throw new Error("REALTIME_PUBLIC_CONTROL_T02_OWNER_BUNDLE_CLOSE_FAILED");
      }
    })();
    return closeFlight;
  };

  const dataPorts = Object.freeze({
    repository,
    identity,
    clock: clockRegistration.port,
    equality,
  });
  return Object.freeze({
    authority,
    service: authority.service,
    projection: authority.projection,
    readCurrentBinding: authority.readCurrentBinding,
    dataPorts,
    issuerReadiness,
    externalEffectCoordinator,
    handoffOutputFence: outputFence,
    readiness: authority.readiness,
    assertReady: authority.assertReady,
    close,
  });
}
