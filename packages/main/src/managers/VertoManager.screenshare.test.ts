import { BehaviorSubject, NEVER, ReplaySubject, Subject } from 'rxjs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { RTCPeerConnectionController } from '../controllers/RTCPeerConnectionController';
import { MediaTrackError } from '../core/errors';

import { WebRTCVertoManager } from './VertoManager';

import type { AttachManager } from './AttachManager';
import type { WebRTCCall } from '../core/entities/Call';
import type { WebRTCApiProvider } from '../dependencies/interfaces';
import type { DeviceController } from '../interfaces/DeviceController';

/**
 * Regression tests for: cancelling the screen-share picker destroyed the call.
 *
 * When the user dismisses the browser's `getDisplayMedia()` prompt, the
 * screenshare RTCPeerConnection emits a `NotAllowedError` on its `errors$`
 * stream and then destroys itself. That error used to be forwarded verbatim to
 * the call-level `onError` handler, where `CallFactory.isFatalError()`
 * classified it as fatal (it matches none of the non-fatal cases) and tore the
 * whole call down.
 *
 * An additional peer connection is auxiliary — its failure must never destroy
 * the main call.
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

/** A DOMException-shaped rejection, as Chrome raises when the picker is dismissed. */
function pickerCancelledError(): Error {
  const error = new Error('Permission denied');
  error.name = 'NotAllowedError';
  return error;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WebRTCVertoManager - screen share failure is not fatal to the call', () => {
  let onError: ReturnType<typeof vi.fn>;
  let manager: WebRTCVertoManager;

  beforeEach(() => {
    onError = vi.fn();
    manager = createManager(onError as unknown as (error: Error) => void);
  });

  afterEach(() => {
    manager.destroy();
  });

  it('reports a cancelled screen share as a non-fatal MediaTrackError', async () => {
    const cancelled = pickerCancelledError();
    const started = manager.addScreenMedia();

    controllerFor('screenshare')!.failWith(cancelled);
    await expect(started).rejects.toBe(cancelled);

    expect(onError).toHaveBeenCalledOnce();
    const reported = onError.mock.calls[0][0];
    // MediaTrackError is on CallFactory.isFatalError()'s non-fatal allowlist, so
    // the call survives. A bare NotAllowedError would have been treated as fatal.
    expect(reported).toBeInstanceOf(MediaTrackError);
    expect(reported.cause).toBe(cancelled);
  });

  it('never forwards the raw picker error to the call-level error handler', async () => {
    const cancelled = pickerCancelledError();
    const started = manager.addScreenMedia();

    controllerFor('screenshare')!.failWith(cancelled);
    await expect(started).rejects.toBeDefined();

    for (const [reported] of onError.mock.calls) {
      expect(reported).not.toBe(cancelled);
      expect(reported).toBeInstanceOf(MediaTrackError);
    }
  });

  it('rejects addScreenMedia with the original cause, not an RxJS EmptyError', async () => {
    const cancelled = pickerCancelledError();
    const started = manager.addScreenMedia();

    controllerFor('screenshare')!.failWith(cancelled);

    // The failed peer connection completes connectionState$ as it tears down,
    // which makes firstValueFrom() reject with EmptyError. Callers need the
    // real cause so they can recognise a deliberate cancellation.
    await expect(started).rejects.toBe(cancelled);
    await expect(started).rejects.toHaveProperty('name', 'NotAllowedError');
  });

  it('resets screenShareStatus$ to "none" after a cancelled screen share', async () => {
    const statuses: string[] = [];
    manager.screenShareStatus$.subscribe((status) => statuses.push(status));

    const started = manager.addScreenMedia();
    controllerFor('screenshare')!.failWith(pickerCancelledError());
    await expect(started).rejects.toBeDefined();

    expect(statuses).toEqual(['none', 'starting', 'none']);
    expect(manager.screenShareStatus).toBe('none');
  });

  it('destroys only the screenshare peer connection, leaving the main one alive', async () => {
    const started = manager.addScreenMedia();
    controllerFor('screenshare')!.failWith(pickerCancelledError());
    await expect(started).rejects.toBeDefined();

    expect(controllerFor('screenshare')!.destroy).toHaveBeenCalled();
    expect(controllerFor('main')!.destroy).not.toHaveBeenCalled();
  });
});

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

  it('still reports additional-device failures as non-fatal', async () => {
    const onError = vi.fn();
    manager.destroy();
    controllers = [];
    manager = createManager(onError as unknown as (error: Error) => void);

    const deviceBusy = new Error('Device in use');
    deviceBusy.name = 'NotReadableError';

    const added = manager.addInputDevice({ audio: true });
    controllerFor('additional-device')!.failWith(deviceBusy);

    await expect(added).rejects.toBe(deviceBusy);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0][0]).toBeInstanceOf(MediaTrackError);
  });
});
