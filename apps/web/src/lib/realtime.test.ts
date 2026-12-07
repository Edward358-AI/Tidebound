// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const ioMock = vi.fn();

function createMockSocket(connected = true) {
  const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    connected,
    emit: vi.fn(),
    on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(cb);
    }),
    off: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
      handlers.get(event)?.delete(cb);
    }),
    trigger(event: string, ...args: unknown[]) {
      for (const cb of handlers.get(event) ?? []) {
        cb(...args);
      }
    },
  };
}

vi.mock("socket.io-client", () => ({
  io: (...args: unknown[]) => ioMock(...args),
}));

describe("realtime lazy socket loader", () => {
  beforeEach(() => {
    vi.resetModules();
    ioMock.mockReset();
  });

  it("defers loading socket.io-client until subscription and skips subscribe when unsubscribed early", async () => {
    const socket = createMockSocket(true);
    ioMock.mockReturnValue(socket);

    const mod = await import("./realtime");
    expect(mod.getRealtimeSocket()).toBeNull();
    expect(ioMock).not.toHaveBeenCalled();

    const unsubEarly = mod.subscribeTrain("T-EARLY", vi.fn());
    unsubEarly();

    await vi.waitFor(() => {
      expect(ioMock).toHaveBeenCalledTimes(1);
    });
    expect(socket.emit).not.toHaveBeenCalledWith("train:subscribe", { tripId: "T-EARLY" });
  });

  it("forwards connect/disconnect to sync handlers and re-subscribes on reconnect", async () => {
    const socket = createMockSocket(true);
    ioMock.mockReturnValue(socket);

    const mod = await import("./realtime");
    const onConnect = vi.fn();
    const onDisconnect = vi.fn();

    const unsub = mod.subscribeSyncSession("k7p4m2", { onConnect, onDisconnect });
    await vi.waitFor(() => {
      expect(socket.emit).toHaveBeenCalledWith("sync:subscribe", { code: "K7P4M2" });
    });

    socket.trigger("disconnect");
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    socket.trigger("connect");
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(socket.emit).toHaveBeenCalledWith("sync:subscribe", { code: "K7P4M2" });

    unsub();
    expect(socket.emit).toHaveBeenCalledWith("sync:unsubscribe", { code: "K7P4M2" });
  });
});
