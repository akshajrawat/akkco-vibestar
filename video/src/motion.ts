export const clamp = (value: number) => Math.min(1, Math.max(0, value));
export const mix = (from: number, to: number, amount: number) => from + (to - from) * amount;

/** Linear 0..1 progress through a window starting at `start`. */
export const span = (time: number, start: number, length: number) => clamp((time - start) / length);

export const easeOut = (x: number) => 1 - (1 - x) ** 4;
export const easeInOut = (x: number) => (x < 0.5 ? 4 * x ** 3 : 1 - (2 - 2 * x) ** 3 / 2);
export const easeBack = (x: number) => 1 + 2.4 * (x - 1) ** 3 + 1.4 * (x - 1) ** 2;

/** Eye height while blinking: 1 open, 0 shut. */
export const blink = (time: number, at: number, length = 0.2) => {
  const x = span(time, at, length);
  return 1 - Math.sin(x * Math.PI) ** 2;
};

/** Sharp attack at `at`, exponential fall. */
export const pulse = (time: number, at: number, decay: number) =>
  time < at ? 0 : Math.exp(-(time - at) / decay);

/** Repeatable pseudo-random value in 0..1. */
export const noise = (seed: number) => {
  const value = Math.sin(seed * 127.1 + 11.7) * 43758.5453;
  return value - Math.floor(value);
};
