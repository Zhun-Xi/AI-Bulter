import {
  Children,
  cloneElement,
  createContext,
  Fragment,
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import { cn } from "@/shared/lib/cn";
import { composeRefs } from "@/shared/lib/refs";
import { useLightReceiver } from "@/ui/motion/use_light_field";
import { LiquidGlassFilter } from "./liquid_glass_filter";
import {
  buildDirectionalHighlightGradient,
  buildProgressiveSlices,
  KIMI_GLASS_PRESETS,
  resolveGlassTier,
  type LiquidGlassBlurMode,
  type LiquidGlassTier,
  type LiquidGlassTintMode,
  type LiquidGlassTone,
  type LiquidGlassVariant,
} from "./liquid_glass_math";

/**
 * 防嵌套上下文（对应 Kimi `CompositionLocalProvider(LocalGlassFlat = true)`）。
 *
 * 玻璃容器内部会把此值置为 `true`，子玻璃检测到后自动跳过二次 backdrop 采样与模糊，
 * 直接走轻量化扁平降级，避免多层实时模糊叠加拖垮帧率。
 */
const GlassFlatContext = createContext(false);

export function useIsGlassFlat(): boolean {
  return useContext(GlassFlatContext);
}

export function GlassFlatProvider({
  flat = true,
  children,
}: {
  flat?: boolean;
  children: ReactNode;
}) {
  return <GlassFlatContext.Provider value={flat}>{children}</GlassFlatContext.Provider>;
}

function readMediaQuery(query: string): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(query).matches;
}

function useMediaQueryFlag(query: string): boolean {
  const [matches, setMatches] = useState(() => readMediaQuery(query));

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia(query);
    setMatches(mq.matches);
    const onChange = (event: MediaQueryListEvent): void => setMatches(event.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);

  return matches;
}

function readDocumentDark(): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  const theme = document.documentElement.dataset.theme;
  if (theme === "dark" || document.documentElement.classList.contains("dark")) {
    return true;
  }
  if (theme === "light" || theme === "orange-blue" || theme === "pink-blue" || theme === "pure-white") {
    return false;
  }
  return readMediaQuery("(prefers-color-scheme: dark)");
}

function useResolvedDark(tone: LiquidGlassTone): boolean {
  const [docDark, setDocDark] = useState(readDocumentDark);

  useEffect(() => {
    if (tone !== "auto" || typeof document === "undefined") {
      return;
    }
    const sync = (): void => setDocDark(readDocumentDark());
    sync();

    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });

    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    mq?.addEventListener("change", sync);

    return () => {
      observer.disconnect();
      mq?.removeEventListener("change", sync);
    };
  }, [tone]);

  if (tone === "dark") {
    return true;
  }
  if (tone === "light") {
    return false;
  }
  return docDark;
}

export interface LiquidGlassSurfaceProps extends Omit<ComponentProps<"div">, "children"> {
  /** 预设场景：surface(通用 10px) / capsule(胶囊 24px) / card(卡片 0.15 折射) / bar(渐进模糊条) */
  variant?: LiquidGlassVariant;
  /** 亮暗色调：auto 跟随文档主题，light / dark 强制 */
  tone?: LiquidGlassTone;
  /** 总开关，关闭时直接走 Section 8 降级分支 */
  enabled?: boolean;
  /** 是否启用高斯 / 渐进模糊（默认 true）；关闭后仍保留着色、高光与折射 */
  blur?: boolean;
  /** 折射开关（仅在 Chromium/WebView2 生效），关闭时退化到纯高斯或降级 */
  refraction?: boolean;
  /**
   * 浅色模式是否要求「必须有折射才启用玻璃」（Kimi Section 0 默认规则）。
   * 若希望 Safari/Firefox 浅色下也保留普通毛玻璃，可传 `false`。
   */
  requireRefractionInLight?: boolean;
  /** 允许嵌套玻璃强制启用 backdrop（默认 `false`，遵从 LocalGlassFlat 防嵌套） */
  allowNesting?: boolean;
  /**
   * 作为背景层使用时的快捷开关：定位铺满父容器（`absolute inset-0 pointer-events-none`），
   * 不包裹业务内容，直接作为任意卡片/输入条/导航栏的液态玻璃背景合成层。
   *
   * 注意：背景层是 `backdrop-filter` 的宿主，**不能**位于带有 opacity / transform 动画
   * 或 `will-change` 的祖先之下（Chromium 会把该祖先当作 Backdrop Root，玻璃在动画期间
   * 直接透明）。这类宿主请改用 `asChild`，让玻璃材质直接落在动画元素本身上。
   */
  asBackground?: boolean;
  /**
   * 把玻璃材质直接合并到唯一子元素（透传其 class/style/ref/children）：
   * 子元素自身成为 `backdrop-filter` 宿主，因此对它自己做 transform / scale / opacity
   * 动画时，折射与模糊在动画全程都保持有效。
   */
  asChild?: boolean;
  /** 覆盖模糊半径（px） */
  blurRadius?: number;
  /** 覆盖模糊模式：gaussian 或 progressive（4 级方向渐进） */
  blurMode?: LiquidGlassBlurMode;
  /** progressive 模式下模糊增强的方向 */
  progressiveDirection?: "top" | "bottom";
  /** 覆盖饱和度倍率，Kimi 默认 1.5 */
  saturation?: number;
  /** 覆盖折射带高度比例（× minDim），Kimi 默认 0.10 */
  refractionHeightRatio?: number;
  /** 覆盖折射最大位移比例（× minDim），Kimi 默认 0.20 / 0.15 */
  refractionAmountRatio?: number;
  /** 覆盖深度偏置，Kimi 默认 1.0 */
  depthEffect?: number;
  /** 位移贴图降采样除数（默认自动） */
  mapScale?: number;
  /** 尾部微柔化（px），默认 0 */
  edgeSoften?: number;
  /** 着色模式：subtle(极轻底色) / gradient(深 0.35 浅 0.6 中点渐变) / uniform(均匀底色) */
  tintMode?: LiquidGlassTintMode;
  /** 着色基础 RGB（空格分隔，例如 `"255 255 255"` 或 `"40 40 40"`），不传按亮暗自动取 */
  tintRgb?: string;
  /** 着色不透明度（0..1） */
  tintAlpha?: number;
  /** 渐变着色方向，默认从上往下 */
  tintToTop?: boolean;
  /** 方向性高光入射角（度），Kimi 默认 -40° */
  highlightAngle?: number;
  /** 方向性高光衰减指数，Kimi 默认 3.0 */
  highlightFalloff?: number;
  /** 是否开启单侧上方环境高光（上亮下暗） */
  ambientHighlight?: boolean;
  /** 是否开启 Kimi 浅色重力渐变光泽（顶部 22px 11 段白紫柔光） */
  gravitySheen?: boolean;
  /** 圆角值（传入时写入 style.borderRadius 并同步为滤镜重烘指纹；也可直接通过 Tailwind `rounded-*` 指定） */
  borderRadius?: number | string;
  /** 是否作为点光源受光面接入全局光场（默认 true；fallback / reduced-transparency 下自动跳过） */
  light_receiver?: boolean;
  /** 所属光场作用域（默认 "global"；Alert/Sheet 等浮层可传独立 group 防止穿透遮罩） */
  light_group?: string;
  /** 内容层类名（仅在非 `asBackground` 且存在 children 时生效） */
  contentClassName?: string;
  children?: ReactNode;
}

function buildTintBackground(options: {
  mode: LiquidGlassTintMode;
  rgb: string;
  alpha: number;
  isDark: boolean;
  toTop: boolean;
  tier: LiquidGlassTier;
}): string {
  // Section 8 降级分支：12% 实底（浅色略提亮以保证文字对比度）
  if (options.tier === "fallback") {
    const fallbackAlpha = options.isDark ? 0.14 : 0.72;
    return `rgb(${options.rgb} / ${fallbackAlpha})`;
  }

  if (options.mode === "gradient") {
    const midFactor = options.isDark ? 0.35 : 0.6;
    const dir = options.toTop ? "to top" : "to bottom";
    const startA = options.alpha.toFixed(3);
    const midA = (options.alpha * midFactor).toFixed(3);
    return `linear-gradient(${dir}, rgb(${options.rgb} / ${startA}) 0%, rgb(${options.rgb} / ${midA}) 50%, rgb(${options.rgb} / 0) 100%)`;
  }

  return `rgb(${options.rgb} / ${options.alpha.toFixed(3)})`;
}

function buildGlassShadow(isDark: boolean, tier: LiquidGlassTier): string {
  // 深色仅保留柔和内阴影；浅色用轻外阴影 + 极细外轮廓，
  // 不再叠加 0.6px 白色内描边，避免与 `.liquid-glass__rim` 在非整数 DPI 下错位出白线。
  const innerShadow = isDark
    ? "inset 0 4px 24px rgb(0 0 0 / 0.10)"
    : "inset 0 1px 2px rgb(255 255 255 / 0.22)";

  if (isDark) {
    return `${innerShadow}, 0 0 0 0.5px rgb(255 255 255 / 0.08)`;
  }

  const outerShadow =
    tier === "lens"
      ? "0 4px 20px -4px rgb(16 24 40 / 0.10), 0 1px 4px rgb(16 24 40 / 0.05)"
      : tier === "gaussian"
        ? "0 4px 18px -4px rgb(16 24 40 / 0.09), 0 1px 4px rgb(16 24 40 / 0.04)"
        : "0 2px 8px rgb(16 24 40 / 0.06)";

  return `${outerShadow}, 0 0 0 0.5px rgb(16 24 40 / 0.06), ${innerShadow}`;
}

interface GlassHostProps {
  className?: string;
  style?: CSSProperties;
  ref?: Ref<HTMLDivElement>;
  children?: ReactNode;
  [key: string]: unknown;
}

/**
 * 可复用的 Kimi 液态玻璃合成组件。
 *
 * 两种用法：
 * 1. **容器模式**：直接包裹内容，自动向下提供 `LocalGlassFlat` 防嵌套上下文；
 * 2. **背景模式（`asBackground`）**：作为 `absolute inset-0` 背景合成层放进任意现有组件，
 *    零侵入替换卡片、胶囊、导航栏、输入条背景。
 *
 * 会做 transform / scale / opacity 动画或带 `will-change` 的组件请使用 `asChild`：
 * 让 `backdrop-filter` 直接落在动画元素本身上，避免被祖先的 Backdrop Root 截断。
 */
export const LiquidGlassSurface = memo(function LiquidGlassSurface({
  variant = "surface",
  tone = "auto",
  enabled = true,
  blur = true,
  refraction = true,
  requireRefractionInLight = true,
  allowNesting = false,
  asBackground = false,
  asChild = false,
  blurRadius,
  blurMode,
  progressiveDirection = "bottom",
  saturation,
  refractionHeightRatio,
  refractionAmountRatio,
  depthEffect,
  mapScale,
  edgeSoften,
  tintMode,
  tintRgb,
  tintAlpha,
  tintToTop = false,
  highlightAngle,
  highlightFalloff,
  ambientHighlight,
  gravitySheen,
  borderRadius,
  light_receiver = true,
  light_group = "global",
  className,
  contentClassName,
  style,
  ref,
  children,
  ...rest
}: LiquidGlassSurfaceProps) {
  const react_id = useId();
  const root_ref = useRef<HTMLDivElement | null>(null);
  const filter_id = useMemo(
    () => `kimi-glass-${react_id.replace(/[^a-zA-Z0-9_-]/g, "")}`,
    [react_id],
  );

  const is_parent_glass = useIsGlassFlat();
  const is_nested = is_parent_glass && !allowNesting;
  const is_dark = useResolvedDark(tone);
  const reduced_motion = useMediaQueryFlag("(prefers-reduced-motion: reduce)");
  const reduced_transparency = useMediaQueryFlag("(prefers-reduced-transparency: reduce)");

  const preset = KIMI_GLASS_PRESETS[variant];
  const resolved_blur = blurRadius ?? preset.blurRadius;
  const resolved_blur_mode = blurMode ?? preset.blurMode;
  const resolved_saturation = saturation ?? preset.saturation;
  const resolved_refraction_height = refractionHeightRatio ?? preset.refractionHeightRatio;
  const resolved_refraction_amount = refractionAmountRatio ?? preset.refractionAmountRatio;
  const resolved_depth = depthEffect ?? preset.depthEffect;
  const resolved_edge_soften = edgeSoften ?? preset.edgeSoften;
  const resolved_tint_mode = tintMode ?? preset.tintMode;
  const resolved_tint_alpha = tintAlpha ?? preset.tintAlpha;
  const resolved_tint_rgb = tintRgb ?? (is_dark ? "40 40 40" : "255 255 255");
  const resolved_angle = highlightAngle ?? preset.highlightAngle;
  const resolved_falloff = highlightFalloff ?? preset.highlightFalloff;
  const resolved_ambient = ambientHighlight ?? preset.ambientHighlight;
  const resolved_gravity_sheen = (gravitySheen ?? preset.gravitySheen) && !is_dark;

  const tier = resolveGlassTier({
    enabled,
    isDark: is_dark,
    isNested: is_nested,
    reducedMotion: reduced_motion,
    reducedTransparency: reduced_transparency,
    requireRefractionInLight,
    enableRefraction: refraction && resolved_blur_mode === "gaussian",
  });

  const is_lens = tier === "lens";
  const is_progressive =
    tier !== "fallback" && blur && resolved_blur_mode === "progressive";

  const light_receiver_enabled =
    light_receiver && tier !== "fallback" && !reduced_transparency && !reduced_motion;
  useLightReceiver(root_ref, { group: light_group, enabled: light_receiver_enabled });

  const progressive_slices = useMemo(
    () =>
      is_progressive ? buildProgressiveSlices(resolved_blur, progressiveDirection) : [],
    [is_progressive, resolved_blur, progressiveDirection],
  );

  const rim_gradient = useMemo(
    () =>
      buildDirectionalHighlightGradient({
        isDark: is_dark,
        angleDeg: resolved_angle,
        falloff: resolved_falloff,
        ambient: resolved_ambient,
      }),
    [is_dark, resolved_angle, resolved_falloff, resolved_ambient],
  );

  const backdrop_filter = useMemo(() => {
    if (tier === "fallback" || is_progressive) {
      return undefined;
    }
    const parts: string[] = [];
    if (blur && resolved_blur > 0) {
      parts.push(`blur(${resolved_blur}px)`);
    }
    if (resolved_saturation !== 1) {
      parts.push(`saturate(${resolved_saturation})`);
    }
    if (is_lens) {
      parts.push(`url(#${filter_id})`);
    }
    return parts.length > 0 ? parts.join(" ") : undefined;
  }, [tier, is_progressive, blur, resolved_blur, resolved_saturation, is_lens, filter_id]);

  const tint_bg = useMemo(
    () =>
      buildTintBackground({
        mode: resolved_tint_mode,
        rgb: resolved_tint_rgb,
        alpha: resolved_tint_alpha,
        isDark: is_dark,
        toTop: tintToTop,
        tier,
      }),
    [resolved_tint_mode, resolved_tint_rgb, resolved_tint_alpha, is_dark, tintToTop, tier],
  );

  const shadow_value = useMemo(() => buildGlassShadow(is_dark, tier), [is_dark, tier]);

  const glass_style = useMemo<CSSProperties>(() => {
    const base: CSSProperties & Record<string, string | number | undefined> = {
      background: tint_bg,
      boxShadow: shadow_value,
      "--liquid-glass-rim": rim_gradient,
      "--liquid-glass-solid-bg": is_dark ? "rgb(34 34 38 / 0.92)" : "rgb(255 255 255 / 0.92)",
    };
    if (borderRadius !== undefined) {
      base.borderRadius = typeof borderRadius === "number" ? `${borderRadius}px` : borderRadius;
    }
    if (backdrop_filter) {
      base.backdropFilter = backdrop_filter;
      base.WebkitBackdropFilter = backdrop_filter;
    }
    return base;
  }, [tint_bg, shadow_value, rim_gradient, is_dark, borderRadius, backdrop_filter]);

  const host = asChild ? (Children.only(children) as ReactElement<GlassHostProps>) : null;
  const radius_key = [borderRadius ?? "", className ?? "", host?.props.className ?? ""].join("|");

  const layers = (
    <Fragment key="liquid-glass-layers">
      <LiquidGlassFilter
        id={filter_id}
        enabled={is_lens}
        radiusKey={radius_key}
        refractionHeightRatio={resolved_refraction_height}
        refractionAmountRatio={resolved_refraction_amount}
        depthEffect={resolved_depth}
        mapScale={mapScale}
        edgeSoften={resolved_edge_soften}
      />

      {is_progressive ? (
        <div className="liquid-glass__progressive" aria-hidden="true">
          {progressive_slices.map((slice, index) => (
            <div
              key={index}
              className="liquid-glass__progressive-slice"
              style={{
                backdropFilter: `blur(${slice.blurPx.toFixed(2)}px) saturate(${resolved_saturation})`,
                WebkitBackdropFilter: `blur(${slice.blurPx.toFixed(2)}px) saturate(${resolved_saturation})`,
                maskImage: slice.maskImage,
                WebkitMaskImage: slice.maskImage,
              }}
            />
          ))}
        </div>
      ) : null}

      {resolved_gravity_sheen ? (
        <div className="liquid-glass__gravity-sheen" aria-hidden="true" />
      ) : null}

      {light_receiver_enabled ? (
        <>
          <div className="liquid-glass__point-bleed" aria-hidden="true" />
          <div className="liquid-glass__point-rim" aria-hidden="true" />
          <div className="liquid-glass__emitter-flash" aria-hidden="true" />
        </>
      ) : null}

      <div className="liquid-glass__rim" aria-hidden="true" />
    </Fragment>
  );

  if (host) {
    const {
      children: host_children,
      className: host_class,
      style: host_style,
      ref: host_ref,
      ...host_rest
    } = host.props;
    // 宿主自身的 Tailwind shadow 通过 `--tw-shadow` 动态叠加，保留 hover / focus 阴影切换。
    const merged_style: CSSProperties = {
      ...host_style,
      ...glass_style,
      boxShadow: `var(--tw-shadow, 0 0 #0000), ${shadow_value}`,
      ...style,
    };
    const merged_props: Record<string, unknown> = {
      ...rest,
      ...host_rest,
      className: cn("liquid-glass", host_class, className),
      style: merged_style,
      ref: composeRefs<HTMLDivElement>(root_ref, ref, host_ref),
      "data-glass-tier": tier,
      "data-glass-tone": is_dark ? "dark" : "light",
    };
    return cloneElement(host, merged_props, layers, ...Children.toArray(host_children));
  }

  const root_style: CSSProperties = style ? { ...glass_style, ...style } : glass_style;
  const body =
    asBackground || children === undefined ? null : (
      <div className={cn("liquid-glass__content", contentClassName)}>
        {tier !== "fallback" ? (
          <GlassFlatProvider flat>{children}</GlassFlatProvider>
        ) : (
          children
        )}
      </div>
    );

  return (
    <div
      ref={composeRefs<HTMLDivElement>(root_ref, ref)}
      data-glass-tier={tier}
      data-glass-tone={is_dark ? "dark" : "light"}
      aria-hidden={asBackground ? true : rest["aria-hidden"]}
      className={cn(
        "liquid-glass",
        asBackground && "liquid-glass--bg",
        className,
      )}
      style={root_style}
      {...rest}
    >
      {layers}
      {body}
    </div>
  );
});
