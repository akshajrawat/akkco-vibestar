import type { CSSProperties } from "react";

import { avatarPalette } from "../../apps/core/vibers/appearance";
import { blink, clamp, easeBack, easeInOut, easeOut, mix, noise, pulse, span } from "./motion";
import { cues, duration } from "./timeline";
import { Viber, type ViberLook } from "./Viber";

const center = 960;
const { lilac, periwinkle, violet, ember, rose, sky } = avatarPalette;

const star: ViberLook = {
  shape: "star",
  eyes: "bars",
  colors: { body: "#ffdab6", shade: "#ff8000", rim: "#fff1df" },
};

/** `dark` is where each one is first noticed, `stage` where it stands at the reveal. */
const others: (ViberLook & {
  dark: readonly [x: number, y: number, size: number];
  stage: readonly [x: number, size: number];
})[] = [
  { shape: "blob", eyes: "bars", colors: lilac, dark: [400, 600, 330], stage: [-330, 240] },
  { shape: "cat", eyes: "bars", colors: rose, dark: [1500, 420, 300], stage: [330, 240] },
  { shape: "cloud", eyes: "happy", colors: sky, dark: [620, 250, 190], stage: [-555, 190] },
  { shape: "square", eyes: "round", colors: periwinkle, dark: [1260, 760, 230], stage: [555, 190] },
  {
    shape: "flame",
    eyes: "bars",
    colors: ember,
    dark: [190, 260, 160],
    stage: [-735, 145],
  },
  { shape: "star", eyes: "bars", colors: violet, dark: [1720, 700, 170], stage: [735, 145] },
];

const floor = 590;

const Letters = ({
  text,
  time,
  start,
  end = duration + 1,
  stagger = 0.022,
  className = "",
  style,
}: {
  text: string;
  time: number;
  start: number;
  end?: number;
  stagger?: number;
  className?: string;
  style?: CSSProperties;
}) => {
  if (time < start || time > end + 0.3) {
    return null;
  }

  const leave = span(time, end, 0.25);

  return (
    <div className={`line ${className}`} style={{ ...style, opacity: 1 - leave }}>
      {[...text].map((letter, index) => {
        const shown = easeOut(span(time, start + index * stagger, 0.55));
        return (
          <span
            key={index}
            style={{
              opacity: shown,
              filter: `blur(${(1 - shown) * 14 + leave * 8}px)`,
              transform: `translateY(${(1 - shown) * 18}px)`,
            }}
          >
            {letter}
          </span>
        );
      })}
    </div>
  );
};

const Dust = ({ time, strength }: { time: number; strength: number }) => (
  <svg className="layer" viewBox="0 0 1920 1080" opacity={strength}>
    {Array.from({ length: 54 }, (_, index) => {
      const depth = noise(index + 300);
      const x = (noise(index) * 1920 + time * mix(4, 22, depth)) % 1920;
      const y = (noise(index + 100) * 1080 - time * mix(5, 20, depth) + 1080) % 1080;
      const twinkle = 0.5 + 0.5 * Math.sin(time * mix(0.8, 2.4, depth) + index * 2);
      return (
        <circle
          key={index}
          cx={x}
          cy={y}
          r={mix(0.7, 2.1, depth)}
          fill={index % 3 ? "#ffdab6" : "#cfd0ff"}
          opacity={twinkle * mix(0.08, 0.4, depth)}
        />
      );
    })}
  </svg>
);

const Haze = ({
  x,
  y,
  size,
  color,
  opacity,
}: Record<"x" | "y" | "size" | "opacity", number> & {
  color: string;
}) => (
  <div
    className="layer"
    style={{
      opacity,
      background: `radial-gradient(circle ${size}px at ${x}px ${y}px, ${color}, transparent)`,
    }}
  />
);

const Awakening = ({ time }: { time: number }) => {
  const beat = cues.heartbeats.reduce((sum, at) => sum + pulse(time, at, 0.22), 0);
  const split = easeInOut(span(time, cues.split, 0.4));
  const grow = easeBack(span(time, cues.split + 0.16, 0.42));
  const back = easeInOut(span(time, cues.pullBack, 0.7));
  const shut = cues.blinks.reduce((open, at) => open * blink(time, at), 1);
  const [left, right] = cues.glances;

  const glance =
    -13 * easeOut(span(time, left, 0.16)) +
    26 * easeOut(span(time, right, 0.18)) -
    13 * easeOut(span(time, cues.pullBack, 0.3));

  const open = mix(0.13 + beat * 0.06, 1, grow) * shut;
  const drift = 1 + time * 0.012;

  return (
    <div className="layer" style={{ transform: `scale(${drift})` }}>
      <Haze
        x={center}
        y={mix(540, 480, back)}
        size={mix(520, 420, back)}
        color="#ff800030"
        opacity={span(time, 0.25, 0.4) * (0.15 + beat * 0.6 + split * 0.3)}
      />
      <Viber
        {...star}
        x={center}
        y={mix(530, 470, back)}
        size={mix(640, 330, back)}
        face={clamp(split * 4)}
        spread={split}
        eyeWidth={mix(0.3 + beat * 0.12, 1, grow)}
        open={[open, open]}
        look={[glance, 0]}
        rim={0.5 * Math.sin(Math.PI * span(time, 1.7, 1.5))}
        light={mix(-200, 20, span(time, 1.7, 1.5))}
      />
      <svg className="layer" viewBox="0 0 1920 1080">
        <circle
          className="spark"
          cx={center}
          cy="543"
          r={9 + beat * 9}
          fill="#ffe9d3"
          opacity={span(time, 0.25, 0.3) * clamp(0.55 + beat) * clamp(1 - split * 6)}
        />
      </svg>
      {others.map(({ dark: [x, y, size], ...look }, index) => {
        const woke = span(time, cues.wakes[index], 0.28);
        const lid = easeBack(woke) * blink(time, cues.blinks[1] + index * 0.012);
        const toward = (center - x) / 120;
        return (
          <Viber
            key={look.shape + index}
            {...look}
            x={x}
            y={y}
            size={size}
            face={span(time, cues.wakes[index], 0.06) * mix(0.55, 1, size / 330)}
            open={[lid, lid]}
            look={[toward * easeInOut(span(time, cues.wakes[index] + 0.3, 0.25)), 0]}
          />
        );
      })}
      <Letters
        className="whisper"
        text="Something is awake."
        time={time}
        start={1.6}
        end={2.85}
        style={{ top: 850 }}
      />
      <Letters
        className="whisper"
        text="And it isn’t alone."
        time={time}
        start={3.15}
        end={4.25}
        style={{ top: 890 }}
      />
    </div>
  );
};

const closeUps = [
  {
    ...others[1],
    word: "It listens.",
    x: 1330,
    y: 720,
    size: 1380,
    text: 190,
    from: -165,
    to: -30,
  },
  { ...others[3], word: "It learns.", x: 380, y: 560, size: 1300, text: 1180, from: -130, to: 40 },
  { ...others[4], word: "It builds.", x: 1380, y: 520, size: 1250, text: 190, from: -70, to: -230 },
] as const;

const CloseUp = ({ time }: { time: number }) => {
  const index = cues.closeUps.filter((at) => time >= at).length - 1;
  const shot = closeUps[index];
  const start = cues.closeUps[index];
  const local = span(time, start, 0.75);
  const lid = easeOut(span(local, 0.02, 0.25)) * blink(local, 0.52, 0.22);
  const side = shot.text < center ? 1 : -1;

  return (
    <div
      className="layer"
      style={{
        transform: `translateX(${side * mix(26, -26, local)}px) scale(${1 + local * 0.05})`,
      }}
    >
      <Haze x={shot.x} y={540} size={900} color={`${shot.colors.shade}26`} opacity={1} />
      <Viber
        {...shot}
        tilt={side * mix(-3, 1, easeOut(local))}
        rim={1}
        light={mix(shot.from, shot.to, easeInOut(local))}
        face={1}
        open={[lid, lid]}
        look={[-side * mix(0, 6, easeInOut(span(local, 0.25, 0.3))), 0]}
      />
      <Letters
        className="word"
        text={shot.word}
        time={time}
        start={start + 0.02}
        stagger={0.012}
        style={{ left: shot.text, top: 480 }}
      />
    </div>
  );
};

/** One breath of darkness: light gathers back to the point it came from. */
const Gather = ({ time }: { time: number }) => {
  const x = span(time, cues.blackout, cues.ignite - cues.blackout);

  return (
    <svg className="layer" viewBox="0 0 1920 1080">
      {Array.from({ length: 70 }, (_, index) => {
        const progress = clamp(x * 1.5 - noise(index + 40) * 0.5) ** 2.2;
        const angle = noise(index) * Math.PI * 2;
        const reach = mix(260, 1050, noise(index + 70)) * (1 - progress);
        const tail = reach + 8 + progress * 70 * (1 - progress) * 4;
        return (
          <line
            key={index}
            x1={center + Math.cos(angle) * reach}
            y1={410 + Math.sin(angle) * reach}
            x2={center + Math.cos(angle) * tail}
            y2={410 + Math.sin(angle) * tail}
            stroke={[ember, lilac, rose, sky][index % 4].body}
            strokeWidth={mix(1, 2.6, noise(index + 9))}
            strokeLinecap="round"
            opacity={Math.sin(Math.PI * progress) * 0.8}
          />
        );
      })}
      <circle cx={center} cy="410" r={1 + x ** 3 * 8} fill="#fff1df" opacity={x} />
    </svg>
  );
};

const Reveal = ({ time }: { time: number }) => {
  const local = time - cues.ignite;
  const pop = easeBack(span(local, 0, 0.5));
  const flash = pulse(time, cues.ignite, 0.16);
  const off = easeOut(span(time, cues.lightsOut, 0.28));
  const on = 1 - off;
  const wink = blink(time, cues.wink, 0.26);
  const shut = 1 - easeInOut(span(time, cues.close, 0.12));
  const ring = easeOut(span(local, 0, 1.1));
  const watching = time > cues.lightsOut;
  const open = watching ? easeOut(span(time, cues.lightsOut + 0.02, 0.16)) * shut : 1;
  const hop = Math.sin(Math.PI * span(local, 0.55, 0.36)) * 22;
  const breath = Math.sin(local * 3.4) * 5 * span(local, 0.9, 0.4);
  const gone = 1 - span(time, 9.86, 0.06);

  return (
    <div className="layer" style={{ transform: `scale(${1 + local * 0.012})` }}>
      <Haze x={center} y={410} size={620} color="#ff800020" opacity={on * span(local, 0, 0.2)} />
      <Haze x={center} y={410} size={880} color="#ffb066" opacity={flash * 0.8} />
      <svg className="layer" viewBox="0 0 1920 1080">
        <circle
          cx={center}
          cy="410"
          r={100 + ring * 1050}
          fill="none"
          stroke="#ffdab6"
          strokeWidth={mix(16, 0.5, ring)}
          opacity={(1 - ring) * 0.6}
        />
        <radialGradient id="floor">
          <stop offset="0" stopColor="#ff8000" stopOpacity="0.85" />
          <stop offset="0.45" stopColor="#ff8000" stopOpacity="0.3" />
          <stop offset="1" stopColor="#ff8000" stopOpacity="0" />
        </radialGradient>
        <ellipse
          cx={center}
          cy="604"
          rx={320 - hop * 3}
          ry="13"
          fill="url(#floor)"
          opacity={on * pop}
        />
      </svg>
      {others.map(({ stage: [x, size], dark, ...look }, index) => {
        const arrive = easeOut(span(local, 0.3 + Math.floor(index / 2) * 0.14, 0.6));
        const lid = blink(time, 8.45 + noise(index) * 0.35);
        const standing = floor - size * 0.43;
        return (
          <Viber
            key={look.shape + dark[0]}
            {...look}
            x={center + x * mix(0.8, 1, arrive)}
            y={standing + (1 - arrive) * 16}
            size={size}
            rim={arrive * on * mix(1, 0.6, size < 200 ? 1 : 0)}
            light={
              x < 0 ? mix(-110, -50, span(local, 0.3, 1.5)) : mix(-70, -130, span(local, 0.3, 1.5))
            }
            face={arrive * on * 0.9}
            open={[lid, lid]}
            look={[-Math.sign(x) * 5 * easeInOut(span(local, 0.9, 0.3)), 0]}
          />
        );
      })}
      <div className="layer" style={{ opacity: gone }}>
        <Viber
          {...star}
          eyes={watching ? "bars" : "happy"}
          mouth={watching ? undefined : "cat"}
          x={center}
          y={floor - 186 - hop - breath}
          size={430 * mix(0.35, 1, pop)}
          tilt={(1 - pop) * -24 + Math.sin(local * 2.2) * 1.6 * on}
          squash={1 - Math.sin(Math.PI * span(local, 0.88, 0.2)) * 0.07}
          lit={on}
          glow={watching ? 1 : 0}
          open={[open, open * wink]}
          look={[0, 0]}
        />
      </div>
      <div style={{ opacity: on }}>
        <Letters
          className="wordmark"
          text="Vibestar"
          time={time}
          start={cues.ignite + 0.2}
          stagger={0.04}
          style={{ top: 668 }}
        />
        <Letters
          className="tagline"
          text="You’re not working alone."
          time={time}
          start={cues.tagline}
          stagger={0.01}
          style={{ top: 862 }}
        />
      </div>
    </div>
  );
};

export const Film = ({ time }: { time: number }) => {
  const dark = time >= cues.blackout && time < cues.ignite;

  return (
    <main>
      {time < cues.closeUps[0] && <Awakening time={time} />}
      {time >= cues.closeUps[0] && time < cues.blackout && <CloseUp time={time} />}
      {dark && <Gather time={time} />}
      {time >= cues.ignite && <Reveal time={time} />}
      <Dust
        time={time}
        strength={span(time, 0.3, 1.5) * (dark ? 0.2 : 0.8) * (1 - span(time, cues.lightsOut, 0.5))}
      />
    </main>
  );
};
