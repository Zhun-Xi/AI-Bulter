import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { cn } from "@/shared/lib/cn";
import { prefersReducedMotion } from "@/ui/motion/reduced_motion";

export type GradualBlurPosition = "top" | "bottom" | "left" | "right";
export type GradualBlurCurve = "linear" | "bezier" | "ease-in" | "ease-out" | "ease-in-out";
export type GradualBlurTarget = "parent" | "page";
export type GradualBlurPreset =
  | "top"
  | "bottom"
  | "left"
  | "right"
  | "subtle"
  | "intense"
  | "smooth"
  | "sharp"
  | "header"
  | "footer"
  | "sidebar"
  | "page-header"
  | "page-footer";

export interface GradualBlurProps {
  position?: GradualBlurPosition;
  strength?: number;
  height?: string;
  width?: string;
  divCount?: number;
  exponential?: boolean;
  /** 本应用弹窗为 z-50、Toast 为 z-[60]；页面内局部使用时请显式传入更小层级。 */
  zIndex?: number;
  animated?: boolean | "scroll";
  duration?: string;
  easing?: string;
  opacity?: number;
  curve?: GradualBlurCurve;
  responsive?: boolean;
  mobileHeight?: string;
  tabletHeight?: string;
  desktopHeight?: string;
  mobileWidth?: string;
  tabletWidth?: string;
  desktopWidth?: string;
  preset?: GradualBlurPreset;
  gpuOptimized?: boolean;
  hoverIntensity?: number;
  target?: GradualBlurTarget;
  onAnimationComplete?: () => void;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

interface ResolvedConfig {
  position: GradualBlurPosition;
  strength: number;
  height: string;
  width: string | undefined;
  divCount: number;
  exponential: boolean;
  zIndex: number;
  animated: boolean | "scroll";
  duration: string;
  easing: string;
  opacity: number;
  curve: GradualBlurCurve;
  responsive: boolean;
  mobileHeight: string | undefined;
  tabletHeight: string | undefined;
  desktopHeight: string | undefined;
  mobileWidth: string | undefined;
  tabletWidth: string | undefined;
  desktopWidth: string | undefined;
  gpuOptimized: boolean;
  hoverIntensity: number | undefined;
  target: GradualBlurTarget;
  className: string;
}

const RESIZE_DEBOUNCE_MS = 100;

const DEFAULT_CONFIG: ResolvedConfig = {
  position: "bottom",
  strength: 2,
  height: "6rem",
  width: undefined,
  divCount: 5,
  exponential: false,
  zIndex: 1000,
  animated: false,
  duration: "0.3s",
  easing: "ease-out",
  opacity: 1,
  curve: "linear",
  responsive: false,
  mobileHeight: undefined,
  tabletHeight: undefined,
  desktopHeight: undefined,
  mobileWidth: undefined,
  tabletWidth: undefined,
  desktopWidth: undefined,
  gpuOptimized: false,
  hoverIntensity: undefined,
  target: "parent",
  className: "",
};

const PRESETS: Record<GradualBlurPreset, Partial<ResolvedConfig>> = {
  top: { position: "top", height: "6rem" },
  bottom: { position: "bottom", height: "6rem" },
  left: { position: "left", height: "6rem" },
  right: { position: "right", height: "6rem" },

  subtle: { height: "4rem", strength: 1, opacity: 0.8, divCount: 3 },
  intense: { height: "10rem", strength: 4, divCount: 8, exponential: true },

  smooth: { height: "8rem", curve: "bezier", divCount: 10 },
  sharp: { height: "5rem", curve: "linear", divCount: 4 },

  header: { position: "top", height: "8rem", curve: "ease-out" },
  footer: { position: "bottom", height: "8rem", curve: "ease-out" },
  sidebar: { position: "left", height: "6rem", strength: 2.5 },

  "page-header": {
    position: "top",
    height: "10rem",
    target: "page",
    strength: 3,
  },
  "page-footer": {
    position: "bottom",
    height: "10rem",
    target: "page",
    strength: 3,
  },
};

const CURVE_FUNCTIONS: Record<GradualBlurCurve, (progress: number) => number> = {
  linear: (p) => p,
  bezier: (p) => p * p * (3 - 2 * p),
  "ease-in": (p) => p * p,
  "ease-out": (p) => 1 - Math.pow(1 - p, 2),
  "ease-in-out": (p) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2),
};

const GRADIENT_DIRECTIONS: Record<GradualBlurPosition, string> = {
  top: "to top",
  bottom: "to bottom",
  left: "to left",
  right: "to right",
};

function resolveConfig(props: GradualBlurProps): ResolvedConfig {
  const preset_config = props.preset ? PRESETS[props.preset] : undefined;
  return {
    position: props.position ?? preset_config?.position ?? DEFAULT_CONFIG.position,
    strength: props.strength ?? preset_config?.strength ?? DEFAULT_CONFIG.strength,
    height: props.height ?? preset_config?.height ?? DEFAULT_CONFIG.height,
    width: props.width ?? preset_config?.width ?? DEFAULT_CONFIG.width,
    divCount: props.divCount ?? preset_config?.divCount ?? DEFAULT_CONFIG.divCount,
    exponential: props.exponential ?? preset_config?.exponential ?? DEFAULT_CONFIG.exponential,
    zIndex: props.zIndex ?? preset_config?.zIndex ?? DEFAULT_CONFIG.zIndex,
    animated: props.animated ?? preset_config?.animated ?? DEFAULT_CONFIG.animated,
    duration: props.duration ?? preset_config?.duration ?? DEFAULT_CONFIG.duration,
    easing: props.easing ?? preset_config?.easing ?? DEFAULT_CONFIG.easing,
    opacity: props.opacity ?? preset_config?.opacity ?? DEFAULT_CONFIG.opacity,
    curve: props.curve ?? preset_config?.curve ?? DEFAULT_CONFIG.curve,
    responsive: props.responsive ?? preset_config?.responsive ?? DEFAULT_CONFIG.responsive,
    mobileHeight:
      props.mobileHeight ?? preset_config?.mobileHeight ?? DEFAULT_CONFIG.mobileHeight,
    tabletHeight:
      props.tabletHeight ?? preset_config?.tabletHeight ?? DEFAULT_CONFIG.tabletHeight,
    desktopHeight:
      props.desktopHeight ?? preset_config?.desktopHeight ?? DEFAULT_CONFIG.desktopHeight,
    mobileWidth: props.mobileWidth ?? preset_config?.mobileWidth ?? DEFAULT_CONFIG.mobileWidth,
    tabletWidth: props.tabletWidth ?? preset_config?.tabletWidth ?? DEFAULT_CONFIG.tabletWidth,
    desktopWidth:
      props.desktopWidth ?? preset_config?.desktopWidth ?? DEFAULT_CONFIG.desktopWidth,
    gpuOptimized:
      props.gpuOptimized ?? preset_config?.gpuOptimized ?? DEFAULT_CONFIG.gpuOptimized,
    hoverIntensity:
      props.hoverIntensity ?? preset_config?.hoverIntensity ?? DEFAULT_CONFIG.hoverIntensity,
    target: props.target ?? preset_config?.target ?? DEFAULT_CONFIG.target,
    className: props.className ?? preset_config?.className ?? DEFAULT_CONFIG.className,
  };
}

function resolveResponsiveSize(
  base: string | undefined,
  viewport_width: number | null,
  mobile?: string,
  tablet?: string,
  desktop?: string,
): string | undefined {
  if (viewport_width === null) {
    return base;
  }
  if (viewport_width <= 480 && mobile) {
    return mobile;
  }
  if (viewport_width <= 768 && tablet) {
    return tablet;
  }
  if (viewport_width <= 1024 && desktop) {
    return desktop;
  }
  return base;
}

function parseDurationMs(duration: string): number {
  const value = Number.parseFloat(duration);
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return duration.trim().toLowerCase().endsWith("ms") ? value : value * 1000;
}

function useViewportWidth(enabled: boolean): number | null {
  const [width, setWidth] = useState<number | null>(() => {
    if (!enabled || typeof window === "undefined") {
      return null;
    }
    return window.innerWidth;
  });

  useEffect(() => {
    if (!enabled || typeof window === "undefined") {
      return;
    }
    setWidth(window.innerWidth);
    let timer: ReturnType<typeof setTimeout> | null = null;

    function handleResize(): void {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      timer = window.setTimeout(() => {
        timer = null;
        setWidth(window.innerWidth);
      }, RESIZE_DEBOUNCE_MS);
    }

    window.addEventListener("resize", handleResize);
    return () => {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      window.removeEventListener("resize", handleResize);
    };
  }, [enabled]);

  if (!enabled || typeof window === "undefined") {
    return null;
  }
  return width ?? window.innerWidth;
}

/**
 * 分层渐进模糊遮罩：通过叠加多层带线性渐变 mask 的 `backdrop-filter`，
 * 在父容器边缘或视口边缘形成平滑过渡的模糊区域。
 */
export const GradualBlur = memo(function GradualBlur(props: GradualBlurProps) {
  const { onAnimationComplete, style, children } = props;
  const config = resolveConfig(props);

  const container_ref = useRef<HTMLDivElement | null>(null);
  const on_animation_complete_ref = useRef(onAnimationComplete);
  on_animation_complete_ref.current = onAnimationComplete;

  const [is_hovered, setHovered] = useState(false);
  const [is_scroll_visible, setScrollVisible] = useState(() => config.animated !== "scroll");
  const viewport_width = useViewportWidth(config.responsive);

  useEffect(() => {
    if (config.animated !== "scroll") {
      setScrollVisible(true);
      return;
    }
    const element = container_ref.current;
    if (!element || typeof IntersectionObserver === "undefined") {
      setScrollVisible(true);
      return;
    }
    setScrollVisible(false);
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry) {
          setScrollVisible(entry.isIntersecting);
        }
      },
      { threshold: 0.1 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [config.animated]);

  useEffect(() => {
    if (config.animated !== "scroll" || !is_scroll_visible) {
      return;
    }
    if (!on_animation_complete_ref.current) {
      return;
    }
    const delay_ms = prefersReducedMotion() ? 0 : parseDurationMs(config.duration);
    const timer = window.setTimeout(() => {
      on_animation_complete_ref.current?.();
    }, delay_ms);
    return () => window.clearTimeout(timer);
  }, [config.animated, config.duration, is_scroll_visible]);

  const is_visible = config.animated !== "scroll" || is_scroll_visible;
  const has_hover = config.hoverIntensity !== undefined;
  const resolved_height = resolveResponsiveSize(
    config.height,
    viewport_width,
    config.mobileHeight,
    config.tabletHeight,
    config.desktopHeight,
  );
  const resolved_width = resolveResponsiveSize(
    config.width,
    viewport_width,
    config.mobileWidth,
    config.tabletWidth,
    config.desktopWidth,
  );

  const blur_layers = useMemo<CSSProperties[]>(() => {
    const div_count = Math.max(1, Math.floor(config.divCount));
    const increment = 100 / div_count;
    const current_strength =
      is_hovered && config.hoverIntensity !== undefined
        ? config.strength * config.hoverIntensity
        : config.strength;
    const curve_func = CURVE_FUNCTIONS[config.curve];
    const direction = GRADIENT_DIRECTIONS[config.position];
    const transition =
      config.animated && config.animated !== "scroll"
        ? `backdrop-filter ${config.duration} ${config.easing}`
        : undefined;

    const layers: CSSProperties[] = [];
    for (let i = 1; i <= div_count; i += 1) {
      const progress = curve_func(i / div_count);
      const blur_value = config.exponential
        ? Math.pow(2, progress * 4) * 0.0625 * current_strength
        : 0.0625 * (progress * div_count + 1) * current_strength;

      const p1 = Math.round((increment * i - increment) * 10) / 10;
      const p2 = Math.round(increment * i * 10) / 10;
      const p3 = Math.round((increment * i + increment) * 10) / 10;
      const p4 = Math.round((increment * i + increment * 2) * 10) / 10;

      let gradient = `transparent ${p1}%, black ${p2}%`;
      if (p3 <= 100) {
        gradient += `, black ${p3}%`;
      }
      if (p4 <= 100) {
        gradient += `, transparent ${p4}%`;
      }

      const mask_image = `linear-gradient(${direction}, ${gradient})`;
      const backdrop_filter = `blur(${blur_value.toFixed(3)}rem)`;

      const layer: CSSProperties = {
        maskImage: mask_image,
        WebkitMaskImage: mask_image,
        backdropFilter: backdrop_filter,
        WebkitBackdropFilter: backdrop_filter,
        opacity: config.opacity,
        transition,
      };
      if (config.gpuOptimized) {
        layer.transform = "translateZ(0)";
        layer.willChange = "backdrop-filter";
      }
      layers.push(layer);
    }
    return layers;
  }, [
    config.animated,
    config.curve,
    config.divCount,
    config.duration,
    config.easing,
    config.exponential,
    config.gpuOptimized,
    config.hoverIntensity,
    config.opacity,
    config.position,
    config.strength,
    is_hovered,
  ]);

  const is_vertical = config.position === "top" || config.position === "bottom";
  const is_page_target = config.target === "page";

  const container_style: CSSProperties = {
    position: is_page_target ? "fixed" : "absolute",
    pointerEvents: has_hover ? "auto" : "none",
    opacity: is_visible ? 1 : 0,
    transition: config.animated ? `opacity ${config.duration} ${config.easing}` : undefined,
    zIndex: is_page_target ? config.zIndex + 100 : config.zIndex,
  };

  if (is_vertical) {
    container_style.height = resolved_height;
    container_style.width = resolved_width || "100%";
    container_style[config.position] = 0;
    container_style.left = 0;
    container_style.right = 0;
  } else {
    container_style.width = resolved_width || resolved_height;
    container_style.height = "100%";
    container_style[config.position] = 0;
    container_style.top = 0;
    container_style.bottom = 0;
  }

  const merged_style: CSSProperties = style ? { ...container_style, ...style } : container_style;

  return (
    <div
      ref={container_ref}
      className={cn(
        "gradual-blur isolate",
        is_page_target ? "gradual-blur-page" : "gradual-blur-parent",
        config.className,
      )}
      style={merged_style}
      onMouseEnter={has_hover ? () => setHovered(true) : undefined}
      onMouseLeave={has_hover ? () => setHovered(false) : undefined}
    >
      <div
        className="gradual-blur-inner pointer-events-none relative h-full w-full"
        aria-hidden="true"
      >
        {blur_layers.map((layer_style, index) => (
          <div key={index} className="absolute inset-0" style={layer_style} />
        ))}
      </div>
      {children ? <div className="relative">{children}</div> : null}
    </div>
  );
});
