import { useEffect, useState } from "react";

export type Breakpoint = "wide" | "medium" | "narrow";

const WIDE_MIN_WIDTH = 1024;
const MEDIUM_MIN_WIDTH = 768;

function resolveBreakpoint(width: number): Breakpoint {
  if (width >= WIDE_MIN_WIDTH) {
    return "wide";
  }
  if (width >= MEDIUM_MIN_WIDTH) {
    return "medium";
  }
  return "narrow";
}

/** 三档响应式断点：wide ≥1024、medium 768–1023、narrow <768。 */
export function useBreakpoint(): Breakpoint {
  const [breakpoint, setBreakpoint] = useState<Breakpoint>(() =>
    resolveBreakpoint(window.innerWidth),
  );

  useEffect(() => {
    const handleResize = () => setBreakpoint(resolveBreakpoint(window.innerWidth));
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  return breakpoint;
}
