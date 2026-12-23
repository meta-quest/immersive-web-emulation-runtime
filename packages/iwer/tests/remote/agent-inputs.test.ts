/**
 * Copyright (c) Meta Platforms, Inc. and affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 */

import { P_SESSION, P_SPACE } from '../../src/private.js';
import { mat4, quat, vec3 } from 'gl-matrix';

import { REMOTE_METHOD_SCHEMAS } from '../../src/remote/catalog.js';
import { XRDevice } from '../../src/device/XRDevice.js';
import { XRFrame } from '../../src/frameloop/XRFrame.js';
import { ease } from '../../src/remote/hand-motion.js';
import { metaQuest3 } from '../../src/device/configs/headset/meta.js';
import type {
  AnimateToMovesResult,
  AnimateToResult,
  GetTransformResult,
  TargetResolver,
} from '../../src/remote/types.js';
import type { Quat, Vec3 } from '../../src/types/state.js';

const FRAME_MS = 1000 / 72;

type Box = { min: number[]; max: number[] };

/** A resolver over named boxes the test can move; records its lookups. */
const boxResolver = (
  boxes: Record<string, Box>,
  calls: { target: unknown; device: string; intent: string }[] = [],
): TargetResolver => ({
  resolve(target, context) {
    calls.push({ target, device: context.device, intent: context.intent });
    const name = typeof target === 'string' ? target : target.name;
    const box = boxes[name];
    if (!box) return null;
    const v = (a: number[]) => ({ x: a[0], y: a[1], z: a[2] });
    // The surface point is the top face: IWER must take the box centre.
    const center = box.min.map((m, i) => (m + box.max[i]) / 2);
    return {
      name,
      position: v([center[0], box.max[1], center[2]]),
      normal: v([0, 1, 0]),
      box: { min: v(box.min), max: v(box.max) },
    };
  },
  list() {
    return Object.entries(boxes).map(([name, box]) => ({
      name,
      position: {
        x: (box.min[0] + box.max[0]) / 2,
        y: (box.min[1] + box.max[1]) / 2,
        z: (box.min[2] + box.max[2]) / 2,
      },
    }));
  },
});

const cube = (x: number, y: number, z: number, half = 0.05): Box => ({
  min: [x - half, y - half, z - half],
  max: [x + half, y + half, z + half],
});

const gl = (q: Quat) => quat.fromValues(q.x, q.y, q.z, q.w);

/** The rotation from `a` to `b` in `a`'s own frame: a⁻¹·b. */
const relative = (a: Quat, b: Quat) =>
  quat.multiply(quat.create(), quat.invert(quat.create(), gl(a)), gl(b));

/** The angle of a rotation, in degrees within [0, 180]. */
const angleDeg = (q: quat) =>
  (2 * Math.acos(Math.min(1, Math.abs(q[3]))) * 180) / Math.PI;

/** True when two quaternions are the same rotation (q and -q are). */
const sameRotation = (a: quat, b: quat, eps = 1e-6) =>
  Math.abs(Math.abs(quat.dot(a, b)) - 1) < eps;

const axisAngle = (axis: [number, number, number], degrees: number) =>
  quat.setAxisAngle(
    quat.create(),
    vec3.normalize(vec3.create(), vec3.fromValues(...axis)),
    (degrees * Math.PI) / 180,
  );

describe('remote control for agent-controlled time (iwer 2.11)', () => {
  let device: XRDevice;
  let frame: XRFrame;
  let events: string[];

  const mockSession = (target: XRDevice) => {
    const session = {
      mode: 'immersive-vr',
      enabledFeatures: [],
      [P_SESSION]: {
        referenceSpaces: [{ [P_SPACE]: { offsetMatrix: mat4.create() } }],
      },
      dispatchEvent: (event: { type: string }) => {
        events.push(event.type);
        return true;
      },
    };
    Object.defineProperty(target, 'activeSession', {
      get: () => session,
      configurable: true,
    });
    frame = { session } as unknown as XRFrame;
  };

  beforeEach(() => {
    events = [];
    device = new XRDevice(metaQuest3);
    mockSession(device);
  });

  afterEach(() => {
    device.remote.forceRelease();
    jest.useRealTimers();
  });

  // The way XRDevice drives a frame: remote control first, then the inputs.
  const runFrame = (deltaMs = FRAME_MS) => {
    device.remote.update(deltaMs);
    device.controllers.left!.onFrameStart(frame);
    device.controllers.right!.onFrameStart(frame);
  };

  /** Runs frames until `promise` settles; returns its value. */
  const run = async <T>(
    promise: Promise<unknown>,
    frames = 600,
  ): Promise<T> => {
    let done = false;
    let value: unknown;
    let error: unknown;
    promise.then(
      (v) => ((done = true), (value = v)),
      (e) => ((done = true), (error = e)),
    );
    for (let i = 0; i < frames && !done; i++) {
      runFrame();
      await Promise.resolve();
    }
    await Promise.resolve();
    if (error) throw error;
    if (!done) throw new Error('did not finish');
    return value as T;
  };

  const transformOf = (id: string) =>
    device.remote.dispatch('get_transform', {
      device: id,
    }) as Promise<GetTransformResult>;

  const place = (id: string, position: Vec3, orientation?: Quat) =>
    run(
      device.remote.dispatch('set_transform', {
        device: id,
        position,
        orientation,
      }),
    );

  const expectVec = (actual: Vec3, expected: Vec3, digits = 6) => {
    expect(actual.x).toBeCloseTo(expected.x, digits);
    expect(actual.y).toBeCloseTo(expected.y, digits);
    expect(actual.z).toBeCloseTo(expected.z, digits);
  };

  // ===========================================================================
  // releaseTimeoutMs
  // ===========================================================================

  describe('releaseTimeoutMs', () => {
    const captureOnce = async (target: XRDevice) => {
      const promise = target.remote.dispatch('set_transform', {
        device: 'headset',
        position: { x: 0, y: 1.6, z: 0 },
      });
      target.remote.update(FRAME_MS);
      await promise;
      expect(target.remote.isCaptured).toBe(true);
    };

    test('defaults to 30 s', () => {
      expect(device.remote.RELEASE_TIMEOUT_MS).toBe(30000);
      expect(device.remote.releaseTimeoutMs).toBe(30000);
    });

    test('null never releases: the device stays captured and programmatic', async () => {
      jest.useFakeTimers();
      const held = new XRDevice(metaQuest3, { releaseTimeoutMs: null });
      mockSession(held);
      expect(held.remote.releaseTimeoutMs).toBeNull();
      expect(held.remote.RELEASE_TIMEOUT_MS).toBe(Infinity);
      await captureOnce(held);
      jest.advanceTimersByTime(24 * 60 * 60 * 1000);
      expect(held.remote.isCaptured).toBe(true);
      expect(held.controlMode).toBe('programmatic');
      // An active immediate method doesn't arm a timer either.
      await held.remote.dispatch('end_session', {}).catch(() => undefined);
      jest.advanceTimersByTime(24 * 60 * 60 * 1000);
      expect(held.controlMode).toBe('programmatic');
      // forceRelease still lets go.
      held.remote.forceRelease();
      expect(held.remote.isCaptured).toBe(false);
      expect(held.controlMode).toBe('manual');
    });

    test('a number releases after that many ms of idle', async () => {
      jest.useFakeTimers();
      const quick = new XRDevice(metaQuest3, { releaseTimeoutMs: 500 });
      mockSession(quick);
      expect(quick.remote.RELEASE_TIMEOUT_MS).toBe(500);
      await captureOnce(quick);
      jest.advanceTimersByTime(499);
      expect(quick.remote.isCaptured).toBe(true);
      jest.advanceTimersByTime(2);
      expect(quick.remote.isCaptured).toBe(false);
      expect(quick.controlMode).toBe('manual');
      quick.remote.forceRelease();
    });

    test('rejects a negative or non-finite timeout', () => {
      expect(() => new XRDevice(metaQuest3, { releaseTimeoutMs: -1 })).toThrow(
        /releaseTimeoutMs must be a number of milliseconds/,
      );
      expect(
        () => new XRDevice(metaQuest3, { releaseTimeoutMs: Infinity }),
      ).toThrow(/releaseTimeoutMs/);
    });

    test('rejects a timeout longer than a timer can hold, which would fire at once', () => {
      expect(
        () => new XRDevice(metaQuest3, { releaseTimeoutMs: 2147483648 }),
      ).toThrow(/from 0 to 2147483647, or null for no timer/);
      const longest = new XRDevice(metaQuest3, {
        releaseTimeoutMs: 2147483647,
      });
      expect(longest.remote.RELEASE_TIMEOUT_MS).toBe(2147483647);
    });
  });

  // ===========================================================================
  // head
  // ===========================================================================

  describe("device id 'head'", () => {
    test('is the headset in queries, placements, look_at and animate_to', async () => {
      await place('head', { x: 0.1, y: 1.5, z: 0.2 });
      expectVec(device.position, { x: 0.1, y: 1.5, z: 0.2 });
      const t = await transformOf('head');
      expect(t.device).toBe('headset');
      expectVec(t.position, { x: 0.1, y: 1.5, z: 0.2 });

      await run(
        device.remote.dispatch('look_at', {
          device: 'head',
          target: { x: 0.1, y: 1.5, z: -1 },
        }),
      );
      const moved = await run<AnimateToResult>(
        device.remote.dispatch('animate_to', {
          device: 'head',
          position: { x: 0, y: 1.6, z: 0 },
          duration: 0.1,
        }),
      );
      expect(moved.device).toBe('headset');
      expectVec(device.position, { x: 0, y: 1.6, z: 0 });
    });

    test("in moves, and 'head' with 'headset' is a duplicate", async () => {
      await expect(
        device.remote.dispatch('animate_to', {
          moves: [
            { device: 'head', position: { x: 0, y: 1, z: 0 } },
            { device: 'headset', position: { x: 0, y: 1, z: 0 } },
          ],
        }),
      ).rejects.toThrow(/'headset' has more than one move/);
      const result = await run<AnimateToMovesResult>(
        device.remote.dispatch('animate_to', {
          moves: [{ device: 'head', position: { x: 0, y: 1.2, z: 0 } }],
          duration: 0.05,
        }),
      );
      expect(result.moves[0].device).toBe('headset');
      expectVec(device.position, { x: 0, y: 1.2, z: 0 });
    });

    test('is in the catalog', () => {
      const schema = REMOTE_METHOD_SCHEMAS.get_transform as {
        properties: { device: { enum: string[] } };
      };
      expect(schema.properties.device.enum).toContain('head');
    });
  });

  // ===========================================================================
  // Target names as positions
  // ===========================================================================

  describe('target names as positions', () => {
    let boxes: Record<string, Box>;
    let calls: { target: unknown; device: string; intent: string }[];

    beforeEach(() => {
      boxes = { ball: cube(0.3, 1.1, -0.5), shelf: cube(-0.4, 1.4, -0.8) };
      calls = [];
      device.remote.setTargetResolver(boxResolver(boxes, calls));
    });

    test('set_transform puts the device at the centre of the target box', async () => {
      await place('controller-right', 'ball' as unknown as Vec3);
      expectVec(device.controllers.right!.position, {
        x: 0.3,
        y: 1.1,
        z: -0.5,
      });
      expect(calls[calls.length - 1]).toEqual({
        target: 'ball',
        device: 'controller-right',
        intent: 'grasp',
      });
    });

    test('look_at turns toward the named target', async () => {
      await place('headset', { x: 0.3, y: 1.1, z: 0.5 });
      await run(
        device.remote.dispatch('look_at', {
          device: 'headset',
          target: 'ball',
        }),
      );
      // Forward (-Z) now points at the ball, straight ahead along -Z.
      const forward = vec3.transformQuat(
        vec3.create(),
        [0, 0, -1],
        device.quaternion.quat,
      );
      expect(forward[0]).toBeCloseTo(0, 6);
      expect(forward[1]).toBeCloseTo(0, 6);
      expect(forward[2]).toBeCloseTo(-1, 6);
    });

    test('animate_to reaches a static target', async () => {
      await place('controller-left', { x: -0.2, y: 1, z: -0.3 });
      const result = await run<AnimateToResult>(
        device.remote.dispatch('animate_to', {
          device: 'controller-left',
          position: 'shelf',
          duration: 0.25,
        }),
      );
      expectVec(result.position, { x: -0.4, y: 1.4, z: -0.8 });
    });

    test('animate_to follows a moving target every frame, and ends on it', async () => {
      await place('controller-right', { x: 0, y: 1, z: 0 });
      const start = { x: 0, y: 1, z: 0 };
      const promise = device.remote.dispatch('animate_to', {
        device: 'controller-right',
        position: 'ball',
        duration: 0.5,
      });
      promise.catch(() => undefined);
      let done = false;
      promise.then(
        () => (done = true),
        () => (done = true),
      );
      let elapsed = 0;
      let frames = 0;
      while (device.remote.queueLength > 0 && frames < 100) {
        // The ball moves along +x before each frame.
        const x = 0.3 + 0.01 * frames;
        boxes.ball = cube(x, 1.1, -0.5);
        runFrame();
        elapsed += FRAME_MS;
        frames++;
        const p = Math.min(1, elapsed / 500);
        const pos = device.controllers.right!.position;
        expect(pos.x).toBeCloseTo(start.x + (x - start.x) * p, 6);
        expect(pos.y).toBeCloseTo(start.y + (1.1 - start.y) * p, 6);
        expect(pos.z).toBeCloseTo(start.z + (-0.5 - start.z) * p, 6);
        await Promise.resolve();
      }
      await promise;
      expect(done).toBe(true);
      // It ends exactly on where the ball was in its last frame.
      expect(device.controllers.right!.position.x).toBeCloseTo(
        0.3 + 0.01 * (frames - 1),
        6,
      );
      // Resolved once at dispatch, then once per frame.
      expect(calls.length).toBe(frames + 1);
    });

    test('a target that stops resolving mid-motion keeps its last position', async () => {
      await place('controller-right', { x: 0, y: 1, z: 0 });
      const promise = device.remote.dispatch('animate_to', {
        device: 'controller-right',
        position: 'ball',
        duration: 0.1,
      });
      promise.catch(() => undefined);
      runFrame();
      delete boxes.ball;
      await run(promise);
      expectVec(device.controllers.right!.position, {
        x: 0.3,
        y: 1.1,
        z: -0.5,
      });
    });

    test('an unknown name is an error at dispatch that names xr list-targets', async () => {
      for (const [method, params] of [
        ['set_transform', { device: 'headset', position: 'bal' }],
        ['look_at', { device: 'headset', target: 'bal' }],
        ['animate_to', { device: 'headset', position: 'bal' }],
        ['animate_to', { moves: [{ device: 'hand-left', position: 'bal' }] }],
      ] as const) {
        await expect(device.remote.dispatch(method, params)).rejects.toThrow(
          /Unknown target 'bal'\. Did you mean 'ball'\? Known targets: ball, .*list_targets \(iwsdk xr list-targets\)/,
        );
      }
      expect(device.remote.queueLength).toBe(0);
    });

    test('a name without a resolver is an error', async () => {
      device.remote.setTargetResolver(null);
      await expect(
        device.remote.dispatch('animate_to', {
          device: 'headset',
          position: 'ball',
        }),
      ).rejects.toThrow(/needs a target resolver/);
    });

    test('the catalog takes a string for set_transform, look_at and animate_to positions', () => {
      const anyOfTypes = (method: string, key: string) =>
        (
          REMOTE_METHOD_SCHEMAS[method] as {
            properties: Record<string, { anyOf: { type: string }[] }>;
          }
        ).properties[key].anyOf.map((s) => s.type);
      expect(anyOfTypes('set_transform', 'position')).toEqual([
        'object',
        'string',
      ]);
      expect(anyOfTypes('look_at', 'target')).toEqual(['object', 'string']);
      expect(anyOfTypes('animate_to', 'position')).toEqual([
        'object',
        'string',
      ]);
    });
  });

  // ===========================================================================
  // moves[]
  // ===========================================================================

  describe('animate_to moves', () => {
    test('moves several devices in lock-step in one queued action', async () => {
      await place('hand-left', { x: -0.2, y: 1, z: -0.2 });
      await place('hand-right', { x: 0.5, y: 0.8, z: 0 });
      const from = {
        left: { x: -0.2, y: 1, z: -0.2 },
        right: { x: 0.5, y: 0.8, z: 0 },
      };
      const to = {
        left: { x: -0.35, y: 1.2, z: -0.4 },
        right: { x: 0.35, y: 1.2, z: -0.4 },
      };
      const promise = device.remote.dispatch('animate_to', {
        moves: [
          { device: 'hand-left', position: to.left },
          { device: 'right-hand', position: to.right },
        ],
        duration: 0.5,
        easing: 'minimum-jerk',
      });
      promise.catch(() => undefined);
      expect(device.remote.queueLength).toBe(1);
      let done = false;
      let result: AnimateToMovesResult | undefined;
      promise.then(
        (r) => ((done = true), (result = r as AnimateToMovesResult)),
        () => (done = true),
      );
      let elapsed = 0;
      while (!done) {
        runFrame();
        elapsed += FRAME_MS;
        const p = ease('minimum-jerk', Math.min(1, elapsed / 500));
        const progress = (side: 'left' | 'right') => {
          const pos = device.hands[side]!.position;
          return (pos.x - from[side].x) / (to[side].x - from[side].x);
        };
        if (elapsed < 500) {
          expect(progress('left')).toBeCloseTo(p, 6);
          expect(progress('right')).toBeCloseTo(p, 6);
        }
        await Promise.resolve();
        await Promise.resolve();
      }
      expect(result!.moves.map((m) => m.device)).toEqual([
        'hand-left',
        'hand-right',
      ]);
      expectVec(result!.moves[0].position, to.left);
      expectVec(result!.moves[1].position, to.right);
      expect(result!.actualDuration).toBeCloseTo(0.5, 1);
    });

    test('rejects a device given twice, and moves with device or top-level keys', async () => {
      await expect(
        device.remote.dispatch('animate_to', {
          moves: [
            { device: 'hand-left', position: { x: 0, y: 1, z: 0 } },
            { device: 'left-hand', position: { x: 0, y: 1, z: 0 } },
          ],
        }),
      ).rejects.toThrow(
        "animate_to moves: 'hand-left' has more than one move; give each device one move.",
      );
      await expect(
        device.remote.dispatch('animate_to', {
          device: 'headset',
          moves: [{ device: 'hand-left' }],
        }),
      ).rejects.toThrow(/takes device or moves, not both/);
      await expect(
        device.remote.dispatch('animate_to', {
          position: { x: 0, y: 1, z: 0 },
          moves: [{ device: 'hand-left' }],
        }),
      ).rejects.toThrow(/takes position in each move, not at the top level/);
      await expect(
        device.remote.dispatch('animate_to', { moves: [] }),
      ).rejects.toThrow(/non-empty array/);
      await expect(
        device.remote.dispatch('animate_to', {
          moves: [{ device: 'hand-left', duration: 1 }],
        }),
      ).rejects.toThrow(/Unknown moves\[0\] keys: duration/);
      await expect(
        device.remote.dispatch('animate_to', { moves: [{ device: 'foot' }] }),
      ).rejects.toThrow(/moves\[0\]\.device must be one of/);
      await expect(device.remote.dispatch('animate_to', {})).rejects.toThrow(
        /needs a device, or moves/,
      );
      expect(device.remote.queueLength).toBe(0);
    });
  });

  // ===========================================================================
  // buttons[]
  // ===========================================================================

  describe('animate_to buttons', () => {
    const squeeze = () =>
      device.controllers.right!.inputSource.gamepad!.buttons[1]!.value;

    test('apply in the frame the motion ends, not before', async () => {
      await place('controller-right', { x: 0.2, y: 1, z: -0.3 });
      await run(
        device.remote.dispatch('set_gamepad_state', {
          device: 'controller-right',
          buttons: [{ index: 1, value: 1 }],
        }),
      );
      runFrame();
      expect(squeeze()).toBe(1);
      events = [];

      const target = { x: 0.1, y: 1.5, z: -0.9 };
      const promise = device.remote.dispatch('animate_to', {
        device: 'controller-right',
        position: target,
        duration: 0.2,
        buttons: [{ index: 1, value: 0 }],
      });
      promise.catch(() => undefined);
      const endFrame = Math.ceil(200 / FRAME_MS); // 15 at 72 Hz
      let frames = 0;
      let elapsed = 0;
      while (device.remote.queueLength > 0) {
        runFrame();
        frames++;
        elapsed += FRAME_MS;
        if (elapsed < 200 - 1e-9) {
          // Still moving: squeeze held, no release yet.
          expect(squeeze()).toBe(1);
          expect(events).not.toContain('squeezeend');
          expect(device.controllers.right!.position.z).toBeGreaterThan(-0.9);
        } else {
          // The last frame of the motion: at the target, squeeze released.
          expectVec(device.controllers.right!.position, target);
          expect(squeeze()).toBe(0);
          expect(events).toContain('squeezeend');
        }
        await Promise.resolve();
        await Promise.resolve();
      }
      await promise;
      expect(frames).toBe(endFrame);
    });

    test('per move, with moves; only for controllers', async () => {
      await run(
        device.remote.dispatch('set_gamepad_state', {
          device: 'controller-left',
          buttons: [{ index: 0, value: 1 }],
        }),
      );
      runFrame();
      await run(
        device.remote.dispatch('animate_to', {
          moves: [
            {
              device: 'controller-left',
              position: { x: -0.2, y: 1.2, z: -0.4 },
              buttons: [{ index: 0, value: 0 }],
            },
            {
              device: 'controller-right',
              position: { x: 0.2, y: 1.2, z: -0.4 },
            },
          ],
          duration: 0.1,
        }),
      );
      expect(
        device.controllers.left!.inputSource.gamepad!.buttons[0]!.value,
      ).toBe(0);

      for (const id of ['hand-right', 'headset', 'gaze']) {
        await expect(
          device.remote.dispatch('animate_to', {
            device: id,
            orientation: { x: 0, y: 0, z: 0, w: 1 },
            buttons: [{ index: 1, value: 0 }],
          }),
        ).rejects.toThrow(/buttons are a controller's gamepad buttons/);
      }
      await expect(
        device.remote.dispatch('animate_to', {
          device: 'controller-right',
          buttons: [{ index: 9, value: 0 }],
        }),
      ).rejects.toThrow(/buttons\[0\]\.index must be 0-5/);
    });

    test('a button write right after waits a frame, so both edges land', async () => {
      // Zero-length motion with a press, then a release queued behind it.
      const pressed = device.remote.dispatch('animate_to', {
        device: 'controller-right',
        duration: 0,
        buttons: [{ index: 1, value: 1 }],
      });
      const released = device.remote.dispatch('set_gamepad_state', {
        device: 'controller-right',
        buttons: [{ index: 1, value: 0 }],
      });
      runFrame();
      expect(squeeze()).toBe(1);
      runFrame();
      expect(squeeze()).toBe(0);
      await Promise.all([pressed, released]);
      expect(events.filter((e) => e.startsWith('squeeze'))).toEqual([
        'squeezestart',
        'squeeze',
        'squeezeend',
      ]);
    });
  });

  // ===========================================================================
  // rotate
  // ===========================================================================

  describe('animate_to rotate', () => {
    // A start pose with yaw, pitch and roll, so a world-axis turn would show.
    const start = quat.normalize(
      quat.create(),
      quat.multiply(
        quat.create(),
        axisAngle([0, 1, 0], 35),
        quat.multiply(
          quat.create(),
          axisAngle([1, 0, 0], -20),
          axisAngle([0, 0, 1], 10),
        ),
      ),
    );
    const startQuat = { x: start[0], y: start[1], z: start[2], w: start[3] };

    const orientationOf = () => {
      const q = device.controllers.right!.quaternion;
      return { x: q.x, y: q.y, z: q.z, w: q.w };
    };

    test.each([
      [120, 60],
      [270, 135],
      [360, 180],
    ])(
      'turns %i° about the local axis from the start pose (%i° halfway)',
      async (degrees, halfway) => {
        await place('controller-right', { x: 0.2, y: 1.2, z: -0.3 }, startQuat);
        const promise = device.remote.dispatch('animate_to', {
          device: 'controller-right',
          rotate: { axis: 'z', degrees },
          duration: 1,
        });
        promise.catch(() => undefined);
        // Frames of 10 ms; check each against start·Rz(degrees·p).
        let elapsed = 0;
        while (device.remote.queueLength > 0) {
          runFrame(10);
          elapsed += 10;
          const p = Math.min(1, elapsed / 1000);
          const expected = quat.multiply(
            quat.create(),
            start,
            axisAngle([0, 0, 1], degrees * p),
          );
          expect(sameRotation(gl(orientationOf()), expected)).toBe(true);
          if (Math.abs(elapsed - 500) < 1e-9) {
            const rel = relative(startQuat, orientationOf());
            expect(angleDeg(rel)).toBeCloseTo(halfway, 4);
            // About the device's own z.
            if (halfway < 180) {
              const axis = vec3.normalize(vec3.create(), [
                rel[0],
                rel[1],
                rel[2],
              ]);
              expect(Math.abs(axis[2])).toBeCloseTo(1, 6);
            } else {
              expect(Math.abs(rel[2])).toBeCloseTo(1, 6);
            }
          }
          await Promise.resolve();
          await Promise.resolve();
        }
        await promise;
        const end = orientationOf();
        if (degrees === 360) {
          // A full turn: back at the start pose, having passed 180° halfway.
          expect(sameRotation(gl(end), start)).toBe(true);
        }
        // The position didn't move.
        expectVec(device.controllers.right!.position, {
          x: 0.2,
          y: 1.2,
          z: -0.3,
        });
      },
    );

    test('a 360° turn really goes round: a quarter of the way is 90°', async () => {
      await place('controller-right', { x: 0, y: 1, z: 0 }, startQuat);
      const promise = device.remote.dispatch('animate_to', {
        device: 'controller-right',
        rotate: { axis: 'z', degrees: 360 },
        duration: 1,
      });
      promise.catch(() => undefined);
      runFrame(250);
      expect(angleDeg(relative(startQuat, orientationOf()))).toBeCloseTo(90, 4);
      runFrame(500);
      expect(angleDeg(relative(startQuat, orientationOf()))).toBeCloseTo(90, 4);
      runFrame(250);
      await promise;
      expect(sameRotation(gl(orientationOf()), start)).toBe(true);
    });

    test("about a yawed device's own z, not world z", async () => {
      // Yawed 90° left: its own z axis points along world +x.
      const yawed = axisAngle([0, 1, 0], 90);
      await place(
        'controller-right',
        { x: 0, y: 1, z: 0 },
        { x: yawed[0], y: yawed[1], z: yawed[2], w: yawed[3] },
      );
      await run(
        device.remote.dispatch('animate_to', {
          device: 'controller-right',
          rotate: { axis: 'z', degrees: 90 },
          duration: 0.2,
        }),
      );
      const end = gl(orientationOf());
      const ownZ = vec3.transformQuat(vec3.create(), [0, 0, 1], end);
      // Its own z stays where it was (world +x)...
      expect(ownZ[0]).toBeCloseTo(1, 6);
      expect(ownZ[1]).toBeCloseTo(0, 6);
      expect(ownZ[2]).toBeCloseTo(0, 6);
      // ...and its x axis turned counter-clockwise about it, to world +y.
      const ownX = vec3.transformQuat(vec3.create(), [1, 0, 0], end);
      expect(ownX[1]).toBeCloseTo(1, 6);
      // A world-z turn would have moved its own z.
      const worldTurn = quat.multiply(
        quat.create(),
        axisAngle([0, 0, 1], 90),
        yawed,
      );
      expect(sameRotation(end, worldTurn)).toBe(false);
    });

    test('positive degrees are counter-clockwise seen from the axis tip', async () => {
      await place(
        'headset',
        { x: 0, y: 1.6, z: 0 },
        { x: 0, y: 0, z: 0, w: 1 },
      );
      await run(
        device.remote.dispatch('animate_to', {
          device: 'headset',
          rotate: { axis: 'y', degrees: 90 },
          duration: 0.1,
        }),
      );
      // Turning left about +y: forward (-z) now points at -x.
      const forward = vec3.transformQuat(
        vec3.create(),
        [0, 0, -1],
        device.quaternion.quat,
      );
      expect(forward[0]).toBeCloseTo(-1, 6);
      expect(forward[2]).toBeCloseTo(0, 6);
    });

    test('takes a vector axis (normalized) and combines with position and easing', async () => {
      await place('controller-left', { x: 0, y: 1, z: 0 }, startQuat);
      const promise = device.remote.dispatch('animate_to', {
        device: 'controller-left',
        position: { x: 0.4, y: 1, z: 0 },
        rotate: { axis: [0, 0, 5], degrees: -120 },
        duration: 1,
        easing: 'minimum-jerk',
      });
      promise.catch(() => undefined);
      runFrame(300);
      const e = ease('minimum-jerk', 0.3);
      const q = device.controllers.left!.quaternion;
      const expected = quat.multiply(
        quat.create(),
        start,
        axisAngle([0, 0, 1], -120 * e),
      );
      expect(sameRotation(quat.fromValues(q.x, q.y, q.z, q.w), expected)).toBe(
        true,
      );
      expect(device.controllers.left!.position.x).toBeCloseTo(0.4 * e, 6);
      runFrame(700);
      await promise;
      expect(device.controllers.left!.position.x).toBeCloseTo(0.4, 6);
    });

    test('rejects rotate with orientation, a zero axis, and bad shapes', async () => {
      const bad = async (rotate: unknown, message: RegExp, extra = {}) =>
        expect(
          device.remote.dispatch('animate_to', {
            device: 'controller-right',
            rotate,
            ...extra,
          }),
        ).rejects.toThrow(message);
      await bad({ axis: 'z', degrees: 90 }, /orientation or rotate, not both/, {
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      });
      await bad({ axis: [0, 0, 0], degrees: 90 }, /must not be a zero vector/);
      await bad({ axis: 'w', degrees: 90 }, /rotate\.axis must be/);
      await bad({ axis: 'constructor', degrees: 90 }, /rotate\.axis must be/);
      await bad({ axis: 'x' }, /rotate\.degrees must be a finite number/);
      await bad(
        { axis: 'x', degrees: 1, angle: 2 },
        /Unknown rotate keys: angle/,
      );
      await expect(
        device.remote.dispatch('animate_to', {
          device: 'hand-right',
          anchor: 'wrist',
          rotate: { axis: 'x', degrees: 30 },
        }),
      ).rejects.toThrow(/does not take anchor 'wrist'/);
    });
  });
});
