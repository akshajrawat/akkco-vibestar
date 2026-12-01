import { noise } from "./motion";
import { cues, duration } from "./timeline";

export const sampleRate = 48_000;
const length = duration * sampleRate;
const tau = Math.PI * 2;

type Voice = (time: number, index: number) => number;

const track = () => [new Float64Array(length), new Float64Array(length)] as const;
const midi = (note: number) => 440 * 2 ** ((note - 69) / 12);

const dry = track();
const wet = track();

/** Adds a voice at `at` for `seconds`. `send` is how much of it reaches the reverb. */
const play = (
  at: number,
  seconds: number,
  gain: number,
  pan: number,
  send: number,
  voice: Voice,
) => {
  const start = Math.round(at * sampleRate);
  const left = Math.cos(((pan + 1) * Math.PI) / 4);
  const right = Math.sin(((pan + 1) * Math.PI) / 4);

  for (let index = 0; index < seconds * sampleRate; index++) {
    const position = start + index;
    if (position < 0 || position >= length) {
      continue;
    }

    const time = index / sampleRate;
    const fade = Math.min(1, time / 0.002, (seconds - time) / 0.01);
    const value = voice(time, index) * gain * fade;
    dry[0][position] += value * left;
    dry[1][position] += value * right;
    wet[0][position] += value * left * send;
    wet[1][position] += value * right * send;
  }
};

const heartbeat = (at: number, gain: number) => {
  for (const [delay, level] of [
    [0, 1],
    [0.17, 0.6],
  ]) {
    play(
      at + delay,
      0.5,
      gain * level,
      0,
      0.25,
      (time) =>
        Math.sin(tau * (46 * time + 1.6 * (1 - Math.exp(-time * 32)))) * Math.exp(-time * 10),
    );
  }
};

const boom = (at: number, gain: number) => {
  play(
    at,
    2.4,
    gain,
    0,
    0.3,
    (time) =>
      Math.tanh(1.8 * Math.sin(tau * (36 * time + 3.2 * (1 - Math.exp(-time * 20))))) *
      Math.exp(-time * 2.6),
  );

  let low = 0;

  play(at, 0.8, gain * 0.5, 0, 0.6, (time, index) => {
    low += (noise(index + 9000) * 2 - 1 - low) * (0.02 + 0.3 * Math.exp(-time * 18));
    return low * Math.exp(-time * 6);
  });
};

const bell = (at: number, note: number, gain: number, pan = 0) => {
  const hz = midi(note);

  play(at, 1.8, gain, pan, 0.75, (time) => {
    const shimmer = Math.sin(tau * hz * 2.76 * time) * Math.exp(-time * 14) * 1.4;
    return Math.sin(tau * hz * time + shimmer) * Math.exp(-time * 4.5);
  });
};

/** Soft servo chirp: the only hint of a machine. */
const chirp = (at: number, from: number, to: number, gain: number, pan = 0) => {
  const seconds = 0.11;
  let phase = 0;

  play(at, seconds, gain, pan, 0.4, (time) => {
    const x = time / seconds;
    phase += (tau * (from + (to - from) * x * x)) / sampleRate;
    return (Math.sin(phase) + 0.25 * Math.sin(phase * 2)) * Math.sin(Math.PI * x) ** 0.8;
  });
};

const tick = (at: number, gain: number, pan = 0) =>
  play(
    at,
    0.05,
    gain,
    pan,
    0.5,
    (time, index) => (Math.sin(tau * 2100 * time) + (noise(index) - 0.5)) * Math.exp(-time * 160),
  );

const whoosh = (at: number, seconds: number, gain: number, direction: -1 | 1) => {
  let low = 0;
  let band = 0;
  const steps = seconds * sampleRate;

  play(at, seconds, gain, direction * 0.35, 0.4, (_, index) => {
    const x = index / steps;
    const cutoff = 0.02 + 0.16 * Math.sin(Math.PI * x) ** 2;
    low += cutoff * band;
    band += cutoff * (noise(index + at * 1000) * 2 - 1 - low - 0.7 * band);
    return band * Math.sin(Math.PI * x) ** 2;
  });
};

const riser = (at: number, seconds: number, gain: number) => {
  let low = 0;
  let band = 0;
  let phase = 0;

  play(at, seconds, gain, 0, 0.15, (time, index) => {
    const x = time / seconds;
    const cutoff = 0.01 + 0.3 * x ** 3;
    low += cutoff * band;
    band += cutoff * (noise(index + 777) * 2 - 1 - low - 0.5 * band);
    phase += (tau * 110 * 2 ** (x * 2)) / sampleRate;
    return (band * 0.7 + Math.sin(phase) * 0.25) * x ** 2.4;
  });
};

const pad = (
  at: number,
  seconds: number,
  notes: readonly number[],
  gain: number,
  attack: number,
  release: number,
) => {
  notes.forEach((note, voice) => {
    for (const detune of [-1, 1]) {
      const hz = midi(note + detune * 0.06);

      play(at, seconds, gain / notes.length, detune * 0.6, 0.6, (time) => {
        const envelope = Math.min(1, time / attack, (seconds - time) / release);
        const sway = 0.8 + 0.2 * Math.sin(tau * 0.4 * time + voice);
        let value = 0;
        for (let harmonic = 1; harmonic <= 5; harmonic++) {
          value += Math.sin(tau * hz * harmonic * time + voice) / harmonic ** 1.7;
        }

        return value * envelope ** 2 * sway;
      });
    }
  });
};

/** Parallel damped combs into allpasses, with offset lengths per side for width. */
const reverb = (input: Float64Array, offset: number) => {
  const output = new Float64Array(length);

  for (const size of [1687, 1931, 2053, 2251, 2399, 2663]) {
    const buffer = new Float64Array(size + offset);
    let damped = 0;
    for (let index = 0; index < length; index++) {
      const slot = index % buffer.length;
      const delayed = buffer[slot];
      damped += (delayed - damped) * 0.55;
      buffer[slot] = input[index] + damped * 0.84;
      output[index] += delayed / 6;
    }
  }

  for (const size of [347, 113, 37]) {
    const buffer = new Float64Array(size + offset);
    for (let index = 0; index < length; index++) {
      const slot = index % buffer.length;
      const delayed = buffer[slot];
      const value = output[index] + delayed * 0.6;
      buffer[slot] = value;
      output[index] = delayed - value * 0.6;
    }
  }

  return output;
};

const compose = () => {
  // D minor in the dark, resolving to its relative F major when the light comes on.
  pad(0, 4.7, [38, 45, 50], 0.1, 1.6, 0.5);
  pad(3, 3.75, [53, 57, 64], 0.06, 1.4, 0.12);
  pad(4.5, 2.25, [34, 46, 53], 0.14, 0.1, 0.1);

  cues.heartbeats.forEach((at) => heartbeat(at, 0.25));
  heartbeat(1.75, 0.2);
  heartbeat(2.6, 0.22);
  heartbeat(3.45, 0.4);
  heartbeat(4.05, 0.45);

  whoosh(cues.split - 0.1, 0.5, 0.2, 1);
  bell(cues.split + 0.16, 69, 0.13);
  chirp(cues.split + 0.24, 420, 880, 0.09, -0.1);
  cues.blinks.forEach((at) => tick(at + 0.09, 0.14));
  chirp(cues.glances[0], 620, 540, 0.06, -0.5);
  chirp(cues.glances[1], 560, 700, 0.06, 0.5);

  cues.wakes.forEach((at, index) => {
    const pan = index % 2 ? 0.6 : -0.6;
    bell(at, [62, 65, 69, 72, 74, 77][index], 0.15, pan);
    chirp(at + 0.02, 500 + index * 90, 760 + index * 110, 0.035, pan);
  });

  cues.closeUps.forEach((at, index) => {
    boom(at, 0.5);
    whoosh(at - 0.16, 0.6, 0.35, index % 2 ? -1 : 1);
    bell(at + 0.02, [70, 74, 77][index], 0.13, index % 2 ? 0.4 : -0.4);
    for (let step = 1; step < 6; step++) {
      tick(at + step * 0.125, 0.06, step % 2 ? 0.5 : -0.5);
    }
  });

  riser(5.6, cues.ignite - 5.6 - 0.06, 0.55);

  boom(cues.ignite, 0.95);
  pad(cues.ignite, 2.2, [41, 53, 57, 60, 64, 67], 0.5, 0.03, 0.9);

  [65, 69, 72, 76, 79, 84].forEach((note, index) =>
    bell(cues.ignite + 0.06 + index * 0.09, note, 0.13, index % 2 ? 0.5 : -0.5),
  );

  bell(cues.tagline, 81, 0.08, 0.3);

  boom(cues.lightsOut, 0.3);
  chirp(cues.wink + 0.06, 660, 990, 0.12, 0.15);
  chirp(cues.wink + 0.17, 990, 1320, 0.12, 0.15);
  tick(cues.close + 0.06, 0.2);
};

/** Renders the whole score as a 16-bit stereo WAV. */
export const renderScore = () => {
  compose();

  const sides = [0, 1].map((side) => {
    const tail = reverb(wet[side], side * 23);
    return dry[side].map((value, index) => {
      const ending = Math.min(1, (length - index) / (0.08 * sampleRate));
      return Math.tanh((value + tail[index] * 0.6) * 0.75) * ending;
    });
  });

  const peak = sides.reduce(
    (highest, side) => side.reduce((max, value) => Math.max(max, Math.abs(value)), highest),
    0,
  );

  const wav = Buffer.alloc(44 + length * 4);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + length * 4, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(length * 4, 40);

  for (let index = 0; index < length; index++) {
    sides.forEach((side, channel) => {
      wav.writeInt16LE(Math.round((side[index] / peak) * 29_000), 44 + index * 4 + channel * 2);
    });
  }

  return wav;
};
