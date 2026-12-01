/** Cue times in seconds, shared by the picture and the score so they cannot drift apart. */
export const duration = 10;
export const fps = 60;

export const cues = {
  heartbeats: [0.4, 0.9],
  split: 1.25,
  blinks: [2.05, 4.25],
  glances: [2.35, 2.75],
  pullBack: 2.95,
  wakes: [3.1, 3.28, 3.46, 3.64, 3.82, 4],
  closeUps: [4.5, 5.25, 6],
  blackout: 6.75,
  ignite: 7.25,
  tagline: 7.75,
  lightsOut: 9.1,
  wink: 9.42,
  close: 9.8,
} as const;
