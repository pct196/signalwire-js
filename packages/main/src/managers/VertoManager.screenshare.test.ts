import { BehaviorSubject, NEVER, ReplaySubject, Subject } from 'rxjs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { RTCPeerConnectionController } from '../controllers/RTCPeerConnectionController';

import { WebRTCVertoManager } from './VertoManager';

import type { AttachManager } from './AttachManager';
import type { WebRTCCall } from '../core/entities/Call';
import type { WebRTCApiProvider } from '../dependencies/interfaces';
import type { DeviceController } from '../interfaces/DeviceController';

/**
 * Regression test: initAdditionalPeerConnection() is shared by
 * addScreenMedia() and addInputDevice(), but drove screenShareStatus$
 * unconditionally — adding a webcam or mic pushed the screen-share status
 * through 'starting' -> 'started' even though nothing was being shared.
 */

// ---------------------------------------------------------------------------
// Mock RTCPeerConnectionController
// ---------------------------------------------------------------------------

vi.mock('../controllers/RTCPeerConnectionController', () => ({
  RTCPeerConnectionController: vi.fn()
}));

interface MockController {
  options: { propose: string };
  id: string;
  firstSDPExchangeCompleted: boolean;
  mediaDirections: { audio: string; video: string };
  localDescription$: typeof NEVER;
  localStream$: BehaviorSubject<MediaStream | null>;
  remoteStream$: BehaviorSubject<MediaStream | null>;
  errors$: ReplaySubject<Error>;
  connectionState$: Subject<string>;
  destroy: ReturnType<typeof vi.fn> & (() => void);
  /** Emulate the real controller's init() failure path. */
  failWith: (error: Error) => void;
}

let controllers: MockController[];

beforeEach(() => {
  controllers = [];
  vi.mocked(RTCPeerConnectionController).mockImplementation(function (
    this: MockController,
    options: { propose: string }
  ) {
    this.options = options;
    this.id = `pc-${controllers.length + 1}-${options.propose}`;
    this.firstSDPExchangeCompleted = false;
    this.mediaDirections = { audio: 'sendrecv', video: 'sendrecv' };
    this.localDescription$ = NEVER;
    this.localStream$ = new BehaviorSubject<MediaStream | null>(null);
    this.remoteStream$ = new BehaviorSubject<MediaStream | null>(null);
    this.errors$ = new ReplaySubject<Error>(1);
    this.connectionState$ = new Subject<string>();
    this.destroy = vi.fn(() => {
      // The real controller completes its streams on destroy.
      this.connectionState$.complete();
    });
    this.failWith = (error: Error) => {
      this.errors$.next(error);
      this.destroy();
    };
    controllers.push(this);
  } as unknown as () => RTCPeerConnectionController);
});

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function createManager(onError: (error: Error) => void): WebRTCVertoManager {
  const callSession = {
    id: 'call-under-test',
    options: {},
    callEvent$: NEVER,
    webrtcMessages$: NEVER,
    clientSession: { iceServers: [] }
  } as unknown as WebRTCCall;

  return new WebRTCVertoManager(
    callSession,
    { detach: vi.fn() } as unknown as AttachManager,
    {} as unknown as DeviceController,
    {} as unknown as WebRTCApiProvider,
    { onError }
  );
}

/** The peer connection created for a given `propose`, or undefined. */
function controllerFor(propose: string): MockController | undefined {
  return controllers.find((c) => c.options.propose === propose);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WebRTCVertoManager - addInputDevice does not touch screen share state', () => {
  let manager: WebRTCVertoManager;

  beforeEach(() => {
    manager = createManager(vi.fn() as unknown as (error: Error) => void);
  });

  afterEach(() => {
    manager.destroy();
  });

  it('leaves screenShareStatus$ at "none" while an additional device is added', async () => {
    const statuses: string[] = [];
    manager.screenShareStatus$.subscribe((status) => statuses.push(status));

    const added = manager.addInputDevice({ audio: true });
    controllerFor('additional-device')!.connectionState$.next('connected');
    await added;

    // Adding a webcam or mic is not a screen share — it must not drive
    // screenShareStatus$ through 'starting' -> 'started'.
    expect(statuses).toEqual(['none']);
    expect(manager.screenShareStatus).toBe('none');
  });
});
