import { describe, it, expect } from 'vitest';
import { PlayerInputs, sanitizeFrame, toTruckInput, WINDOW_AHEAD, MAX_HOLD_TICKS } from '../server/lobby/inputs.js';

describe('lobby input ingest', () => {
  it('normalises untrusted frames', () => {
    expect(sanitizeFrame({ t: 5, s: 9, g: -Infinity, b: 'yes', r: 1 }))
      .toEqual({ t: 5, s: 1, g: 0, b: false, r: false, h: false });
    expect(sanitizeFrame({ t: 1.5 })).toBeNull();
    expect(sanitizeFrame({ t: -1 })).toBeNull();
    expect(sanitizeFrame('junk')).toBeNull();
  });

  it('accepts one frame per tick inside the window only', () => {
    const p = new PlayerInputs();
    expect(p.offer({ t: 10, g: 1 }, 10)).toBe('accepted');
    expect(p.offer({ t: 10, g: -1 }, 10)).toBe('duplicate');
    expect(p.offer({ t: 9 }, 10)).toBe('stale');
    expect(p.offer({ t: 10 + WINDOW_AHEAD }, 10)).toBe('accepted');
    expect(p.offer({ t: 11 + WINDOW_AHEAD }, 10)).toBe('future');
    expect(p.offer({ s: 1 }, 10)).toBe('malformed');
    expect(p.rejected).toEqual({ malformed: 1, stale: 1, future: 1, duplicate: 1 });
    // The first frame for a tick wins.
    expect(p.take(10).frame.g).toBe(1);
  });

  it('repeats the last frame when one is missing, and acks only real ones', () => {
    const p = new PlayerInputs();
    p.offer({ t: 0, g: 1, s: -1 }, 0);
    expect(p.take(0)).toMatchObject({ extrapolated: false, frame: { g: 1, s: -1 } });
    expect(p.take(1)).toMatchObject({ extrapolated: true, frame: { g: 1, s: -1 } });
    expect(p.lastProcessedTick).toBe(0);
  });

  it('releases the controls of a player who has gone silent', () => {
    const p = new PlayerInputs();
    p.offer({ t: 0, g: 1, s: -1, b: true, h: true }, 0);
    p.take(0);
    for (let t = 1; t <= MAX_HOLD_TICKS; t++) expect(p.take(t).frame).toMatchObject({ g: 1, s: -1 });
    const t = MAX_HOLD_TICKS + 1;
    expect(p.take(t).frame).toMatchObject({ g: 0, s: 0, h: false });
    // Back again, boost still held: driving resumes, no second boost.
    p.offer({ t: t + 1, g: 1, b: true }, t + 1);
    expect(p.take(t + 1)).toMatchObject({ extrapolated: false, boostPressed: false, frame: { g: 1 } });
  });

  it('fires boost and respawn on the rising edge only', () => {
    const p = new PlayerInputs();
    p.offer({ t: 0, b: true }, 0);
    p.offer({ t: 1, b: true }, 0);
    expect(p.take(0).boostPressed).toBe(true);
    expect(p.take(1).boostPressed).toBe(false);
    expect(p.take(2).boostPressed).toBe(false); // extrapolated hold
    p.offer({ t: 3, b: false, r: true }, 3);
    expect(p.take(3)).toMatchObject({ boostPressed: false, respawnPressed: true });
  });

  it('maps frames to the truck controls', () => {
    expect(toTruckInput({ s: -0.6, g: 1 })).toEqual({ forward: true, back: false, left: true, right: false, handbrake: false, steer: -0.6 });
    expect(toTruckInput({ s: 0.05, g: -0.5 })).toEqual({ forward: false, back: true, left: false, right: false, handbrake: false, steer: 0 });
    expect(toTruckInput({ s: 0, g: 1, h: true }).handbrake).toBe(true);
  });
});
