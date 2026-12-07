import type { StationId } from "@tidebound/bart-data";
import {
  deriveScheduledDepartures,
  getTransitIndex,
  serviceClockToEpochSec,
  type BartStaticData,
  type SyncCarPosition,
  type SyncPriority,
  type TransitIndex,
} from "@tidebound/bart-math";

import { loadConfig } from "../config";
import {
  parseAlertsProtobuf,
  parseLegacyElevatorsJson,
  parseLegacyEtdJson,
  parseTripUpdatesProtobuf,
} from "../poller/parsers";
import { createBackendServer, type BackendServer } from "../server";
import { getStaticData } from "../static-data";
import { InMemorySnapshotStore } from "../stores/snapshot-store";
import type { SyncSession } from "../stores/types";
import { assertBackendInvariants, type SimActionKind } from "./invariants";
import { synthesizeBaselineSnapshot, type SynthesizeBaselineOptions } from "./synthesizer";

export interface SimRecordedTick {
  receivedAtMs: number;
  tripUpdatesBase64: string;
  etd: { receivedAtMs: number; payload: unknown };
  alerts: { receivedAtMs: number; base64: string };
  elevators: { receivedAtMs: number; payload: unknown };
}

export interface TraceEntry {
  step: number;
  nowMs: number;
  action: SimActionKind;
  detail?: string;
  session: SyncSession | null;
}

export interface RiderHandle {
  riderId: string;
  riderToken: string;
  label: string;
}

export interface SyncSimHarnessOptions {
  staticData?: BartStaticData;
  initialNowMs: number;
  sessionTtlMs?: number;
  initialSynth?: SynthesizeBaselineOptions;
}

export class SyncSimHarness {
  readonly staticData: BartStaticData;
  readonly index: TransitIndex;
  readonly snapshotStore: InMemorySnapshotStore;
  readonly server: BackendServer;
  readonly trace: TraceEntry[] = [];

  private currentNowMs: number;
  private baseUrl = "";
  private activeCode: string | null = null;
  private stepCount = 0;
  private synthOpts: SynthesizeBaselineOptions = {};

  private constructor(
    staticData: BartStaticData,
    initialNowMs: number,
    snapshotStore: InMemorySnapshotStore,
    server: BackendServer,
  ) {
    this.staticData = staticData;
    this.index = getTransitIndex(staticData);
    this.currentNowMs = initialNowMs;
    this.snapshotStore = snapshotStore;
    this.server = server;
  }

  static async start(opts: SyncSimHarnessOptions): Promise<SyncSimHarness> {
    const staticData = opts.staticData ?? getStaticData();
    const index = getTransitIndex(staticData);
    const initial = synthesizeBaselineSnapshot(staticData, opts.initialNowMs, {
      index,
      version: 1,
      ...opts.initialSynth,
    });
    const snapshotStore = new InMemorySnapshotStore(initial.snapshot);
    const config = {
      ...loadConfig({
        PORT: "0",
        RAW_LOG_DIR: "off",
        SYNC_LOG_DIR: "off",
        STATE_DIR: "off",
        WEB_PUSH_ENABLED: "false",
      }),
      ...(opts.sessionTtlMs !== undefined ? { sessionTtlMs: opts.sessionTtlMs } : {}),
    };

    let harnessRef: SyncSimHarness | null = null;
    const server = createBackendServer({
      config,
      staticData,
      snapshotStore,
      nowMs: () => harnessRef?.currentNowMs ?? opts.initialNowMs,
      enablePoller: false,
    });
    const harness = new SyncSimHarness(staticData, opts.initialNowMs, snapshotStore, server);
    harness.synthOpts = opts.initialSynth ?? {};
    harnessRef = harness;

    const port = await server.start(0);
    harness.baseUrl = `http://127.0.0.1:${port}`;
    return harness;
  }

  get nowMs(): number {
    return this.currentNowMs;
  }

  setClock(nextNowMs: number): void {
    this.currentNowMs = nextNowMs;
  }

  /** Advance simulated time and re-synthesize snapshot + evaluate active sync rooms. */
  async advance(
    deltaMs: number,
    mutate?: (cur: SynthesizeBaselineOptions) => SynthesizeBaselineOptions,
  ): Promise<SyncSession | null> {
    const prev = this.peekSession();
    this.currentNowMs += deltaMs;
    if (mutate) {
      this.synthOpts = mutate(this.synthOpts);
    }
    const nextVersion = this.snapshotStore.get().version + 1;
    const { snapshot } = synthesizeBaselineSnapshot(this.staticData, this.currentNowMs, {
      index: this.index,
      version: nextVersion,
      ...this.synthOpts,
    });
    this.snapshotStore.update(() => snapshot);
    this.server.evaluateNow();
    const next = this.peekSession();
    this.recordAndAssert(prev, next, "advance");
    return next;
  }

  /** Replay a captured recorded feed tick through the real poller parsers and DisruptionWatcher. */
  applyRecordedTick(tick: SimRecordedTick): SyncSession | null {
    const prev = this.peekSession();
    this.currentNowMs = tick.receivedAtMs;
    const tuBytes = new Uint8Array(Buffer.from(tick.tripUpdatesBase64, "base64"));
    const alertBytes = new Uint8Array(Buffer.from(tick.alerts.base64, "base64"));
    const overlay = parseTripUpdatesProtobuf(tuBytes, this.staticData, tick.receivedAtMs);
    const etdByStation = parseLegacyEtdJson(tick.etd.payload);
    const alerts = [
      ...parseAlertsProtobuf(alertBytes, this.staticData),
      ...parseLegacyElevatorsJson(tick.elevators.payload, this.staticData),
    ];
    this.snapshotStore.update((cur) => ({
      ...cur,
      version: cur.version + 1,
      updatedAtMs: tick.receivedAtMs,
      tripUpdatesUpdatedAtMs: tick.receivedAtMs,
      etdUpdatedAtMs: tick.etd.receivedAtMs,
      alertsUpdatedAtMs: Math.max(tick.alerts.receivedAtMs, tick.elevators.receivedAtMs),
      overlay,
      etdByStation,
      alerts,
      lastErrors: {},
    }));
    this.server.evaluateNow();
    const next = this.peekSession();
    this.recordAndAssert(prev, next, "recordedTick");
    return next;
  }

  peekSession(): SyncSession | null {
    if (!this.activeCode) return null;
    return this.server.sessionStore.get(this.activeCode, this.currentNowMs);
  }

  async getSession(code = this.activeCode!): Promise<SyncSession> {
    const res = await this.req<{ session: SyncSession }>("GET", `/v1/sync/${code}`);
    if (res.status !== 200) throw new Error(`GET /sync/${code} failed (${res.status})`);
    return res.data.session;
  }

  async createRoom(
    origin: StationId,
    destination?: StationId,
    label = "Rider 1",
    opts?: { nexusHint?: StationId; priority?: SyncPriority },
  ): Promise<{ session: SyncSession; rider: RiderHandle }> {
    const res = await this.req<{ session: SyncSession; riderId: string; riderToken: string }>(
      "POST",
      "/v1/sync",
      {
        origin,
        ...(destination ? { destination } : {}),
        label,
        ...(opts?.nexusHint ? { nexusHint: opts.nexusHint } : {}),
        ...(opts?.priority ? { priority: opts.priority } : {}),
      },
    );
    if (res.status !== 201) {
      throw new Error(`createRoom failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    this.activeCode = res.data.session.code;
    this.recordAndAssert(null, res.data.session, "createRoom", res.data.riderId);
    return {
      session: res.data.session,
      rider: { riderId: res.data.riderId, riderToken: res.data.riderToken, label },
    };
  }

  async join(
    origin: StationId,
    label = "Rider 2",
    code = this.activeCode!,
  ): Promise<{ session: SyncSession; rider: RiderHandle }> {
    const prev = this.server.sessionStore.get(code, this.currentNowMs);
    const res = await this.req<{ session: SyncSession; riderId: string; riderToken: string }>(
      "POST",
      `/v1/sync/${code}/join`,
      { origin, label },
    );
    if (res.status !== 200) {
      throw new Error(`join failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    this.recordAndAssert(prev, res.data.session, "join", res.data.riderId);
    return {
      session: res.data.session,
      rider: { riderId: res.data.riderId, riderToken: res.data.riderToken, label },
    };
  }

  async board(rider: RiderHandle, tripId?: string): Promise<SyncSession> {
    return this.progress(rider, { action: "BOARDED", ...(tripId ? { tripId } : {}) }, "board");
  }

  async undoBoard(rider: RiderHandle): Promise<{ status: number; session: SyncSession | null }> {
    return this.progressRaw(rider, { action: "UNDO_BOARDED" }, "undoBoard");
  }

  async miss(rider: RiderHandle): Promise<SyncSession> {
    return this.progress(rider, { action: "MISSED" }, "miss");
  }

  async madeIt(rider: RiderHandle): Promise<SyncSession> {
    return this.progress(rider, { action: "MADE_IT" }, "madeIt");
  }

  async missedStop(rider: RiderHandle): Promise<SyncSession> {
    return this.progress(rider, { action: "MISSED_STOP" }, "missedStop");
  }

  async arrived(rider: RiderHandle): Promise<SyncSession> {
    return this.progress(rider, { action: "ARRIVED" }, "arrived");
  }

  async catchNext(rider: RiderHandle): Promise<SyncSession> {
    return this.patchRider(rider, { readyMode: "CATCH_NEXT" }, "catchNext");
  }

  async onTime(rider: RiderHandle): Promise<SyncSession> {
    return this.patchRider(rider, { readyMode: "ON_TIME" }, "onTime");
  }

  async editOrigin(rider: RiderHandle, origin: StationId): Promise<SyncSession> {
    return this.patchRider(rider, { origin }, "editOrigin");
  }

  async setCar(rider: RiderHandle, carPosition: SyncCarPosition | null): Promise<SyncSession> {
    return this.patchRider(rider, { carPosition }, "setCar");
  }

  async overrideTrain(rider: RiderHandle, tripId: string): Promise<SyncSession> {
    return this.progress(rider, { action: "OVERRIDE_TRAIN", tripId }, "overrideTrain");
  }

  async undoOverride(rider: RiderHandle): Promise<{ status: number; session: SyncSession | null }> {
    return this.progressRaw(rider, { action: "UNDO_OVERRIDE" }, "undoOverride");
  }

  async suggestDestination(rider: RiderHandle, destination?: StationId): Promise<SyncSession> {
    const code = this.activeCode!;
    const prev = this.peekSession();
    const res = await this.req<{ session: SyncSession }>(
      "POST",
      `/v1/sync/${code}/requests`,
      { ...(destination ? { destination } : { destination: null }) },
      rider.riderToken,
    );
    if (res.status >= 400) {
      throw new Error(`suggestDestination failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    this.recordAndAssert(prev, res.data.session, "suggestDestination", rider.riderId);
    return res.data.session;
  }

  async resolveRequest(
    host: RiderHandle,
    requestId: string,
    decision: "APPROVE" | "DECLINE",
  ): Promise<SyncSession> {
    const code = this.activeCode!;
    const prev = this.peekSession();
    const res = await this.req<{ session: SyncSession }>(
      "POST",
      `/v1/sync/${code}/requests/${requestId}/resolve`,
      { decision },
      host.riderToken,
    );
    if (res.status >= 400) {
      throw new Error(`resolveRequest failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    this.recordAndAssert(prev, res.data.session, "resolveRequest", host.riderId);
    return res.data.session;
  }

  async transferHost(host: RiderHandle, targetRiderId: string): Promise<SyncSession> {
    const code = this.activeCode!;
    const prev = this.peekSession();
    const res = await this.req<{ session: SyncSession }>(
      "POST",
      `/v1/sync/${code}/host`,
      { nextHostRiderId: targetRiderId },
      host.riderToken,
    );
    if (res.status >= 400) {
      throw new Error(`transferHost failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    this.recordAndAssert(prev, res.data.session, "transferHost", host.riderId);
    return res.data.session;
  }

  async kick(host: RiderHandle, targetRiderId: string): Promise<SyncSession | null> {
    const code = this.activeCode!;
    const prev = this.peekSession();
    const res = await this.req<{ session: SyncSession | null }>(
      "DELETE",
      `/v1/sync/${code}/riders/${targetRiderId}`,
      undefined,
      host.riderToken,
    );
    if (res.status >= 400) {
      throw new Error(`kick failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    this.recordAndAssert(prev, res.data.session, "kick", host.riderId);
    return res.data.session;
  }

  async lockRoom(host: RiderHandle, isLocked: boolean): Promise<SyncSession> {
    const code = this.activeCode!;
    const prev = this.peekSession();
    const res = await this.req<{ session: SyncSession }>(
      "PATCH",
      `/v1/sync/${code}`,
      { isLocked },
      host.riderToken,
    );
    if (res.status >= 400) {
      throw new Error(`lockRoom failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    this.recordAndAssert(prev, res.data.session, "lockRoom", host.riderId);
    return res.data.session;
  }

  async plan(actor: RiderHandle, body: Record<string, unknown> = {}): Promise<SyncSession> {
    const code = this.activeCode!;
    const prev = this.peekSession();
    const res = await this.req<{ session: SyncSession }>(
      "POST",
      `/v1/sync/${code}/plan`,
      body,
      actor.riderToken,
    );
    if (res.status >= 400) {
      throw new Error(`plan failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    this.recordAndAssert(prev, res.data.session, "plan", actor.riderId);
    return res.data.session;
  }

  async getOverrideCandidates(
    rider: RiderHandle,
  ): Promise<Array<{ tripId: string; lineId: string; headsign: string; departureSec: number }>> {
    const code = this.activeCode!;
    const res = await this.req<{
      trains: Array<{ tripId: string; lineId: string; headsign: string; departureSec: number }>;
    }>(
      "GET",
      `/v1/sync/${code}/riders/${rider.riderId}/override-trains`,
      undefined,
      rider.riderToken,
    );
    if (res.status >= 400) {
      throw new Error(`getOverrideCandidates failed (${res.status})`);
    }
    return res.data.trains;
  }

  /** Helper to jump clock directly to an explicit target `timeSec` on the active serviceDate. */
  setServiceClock(serviceDate: string, timeSec: number): void {
    this.setClock(serviceClockToEpochSec({ serviceDate, timeSec }) * 1000);
  }

  findDeparturesAt(stationId: StationId) {
    return deriveScheduledDepartures(this.staticData, this.snapshotStore.get().overlay, {
      stationId,
      now: new Date(this.currentNowMs),
      limit: 12,
    });
  }

  async dispose(): Promise<void> {
    await this.server.close();
  }

  private async progress(
    rider: RiderHandle,
    body: Record<string, unknown>,
    action: SimActionKind,
  ): Promise<SyncSession> {
    const { status, session } = await this.progressRaw(rider, body, action);
    if (status >= 400 || !session) {
      throw new Error(`${action} failed (${status})`);
    }
    return session;
  }

  private async progressRaw(
    rider: RiderHandle,
    body: Record<string, unknown>,
    action: SimActionKind,
  ): Promise<{ status: number; session: SyncSession | null }> {
    const code = this.activeCode!;
    const prev = this.peekSession();
    const res = await this.req<{ session?: SyncSession }>(
      "POST",
      `/v1/sync/${code}/riders/${rider.riderId}/progress`,
      body,
      rider.riderToken,
    );
    const next = res.status < 400 ? (res.data.session ?? null) : null;
    if (next) {
      this.recordAndAssert(prev, next, action, rider.riderId);
    }
    return { status: res.status, session: next };
  }

  private async patchRider(
    rider: RiderHandle,
    body: Record<string, unknown>,
    action: SimActionKind,
  ): Promise<SyncSession> {
    const code = this.activeCode!;
    const prev = this.peekSession();
    const res = await this.req<{ session: SyncSession }>(
      "PATCH",
      `/v1/sync/${code}/riders/${rider.riderId}`,
      body,
      rider.riderToken,
    );
    if (res.status >= 400) {
      throw new Error(`${action} failed (${res.status}): ${JSON.stringify(res.data)}`);
    }
    this.recordAndAssert(prev, res.data.session, action, rider.riderId);
    return res.data.session;
  }

  private recordAndAssert(
    prev: SyncSession | null,
    next: SyncSession | null,
    action: SimActionKind,
    actorRiderId?: string,
  ): void {
    this.stepCount += 1;
    this.trace.push({ step: this.stepCount, nowMs: this.currentNowMs, action, session: next });
    try {
      assertBackendInvariants(prev, next, {
        action,
        actorRiderId,
        nowMs: this.currentNowMs,
        overlay: this.snapshotStore.get().overlay,
        staticData: this.staticData,
        stepIndex: this.stepCount,
      });
    } catch (err) {
      const tail = this.trace
        .slice(-5)
        .map((t) => `#${t.step} ${t.action} status=${t.session?.status} rev=${t.session?.revision}`)
        .join(" | ");
      const base = err instanceof Error ? err.message : String(err);
      throw new Error(`${base}\nRecent trace: ${tail}`);
    }
  }

  private async req<T>(method: string, routePath: string, body?: unknown, token?: string) {
    const res = await fetch(`${this.baseUrl}${routePath}`, {
      method,
      headers: {
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { "x-rider-token": token } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json().catch(() => ({}))) as T;
    return { status: res.status, data };
  }
}
