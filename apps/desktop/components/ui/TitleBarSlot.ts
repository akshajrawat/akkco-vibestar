import { createContext, useContext } from "react";

/** Title bar element that the open chat can render its own controls into. */
export const TitleBarSlot = createContext<HTMLElement | null>(null);

export const useTitleBarSlot = () => useContext(TitleBarSlot);
