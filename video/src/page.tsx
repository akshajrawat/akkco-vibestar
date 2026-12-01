import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { Film } from "./Film";
import "./film.css";

const root = createRoot(document.body);

/** Called by the renderer for every frame. Each frame depends on its time alone. */
const renderAt = async (time: number) => {
  await document.fonts.load("600 100px Inter");
  flushSync(() => root.render(<Film time={time} />));
};

Object.assign(window, { renderAt });
