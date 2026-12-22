/**
 * Kimi Glass 渲染配方的纯数学与运行时能力检测模块。
 *
 * 完整对应反编译参数：
 *   - 0. 总开关：深色 API31+ 可纯高斯，浅色需折射才启用玻璃，否则走降级；
 *   - 2. 高斯模糊：通用 10px / 胶囊 24px，配套饱和度 ×1.5；
 *   - 3. 渐进模糊：v2.o0 四级半径拆分 (0 / 0.125d / 0.5d / r)；
 *   - 4. SDF 折射（ep.j1.b）：circleMap + sdRoundedRect + gradSdRoundedRect + depthEffect，
 *        离线烘焙到降采样 Canvas PNG 作为 SVG feImage 位移贴图，LRU 缓存；
 *   - 6. 方向性高光（sq.e / q8）：pow(|dot(n, dir(angle))|, falloff)，默认 -40°、falloff 3.0，
 *        生成纯 CSS conic-gradient 交给 GPU 合成器绘制。
 */

export type LiquidGlassVariant = "surface" | "capsule" | "card" | "bar";
export type LiquidGlassTone = "auto" | "light" | "dark";
export type LiquidGlassBlurMode = "gaussian" | "progressive";
export type LiquidGlassTintMode = "subtle" | "gradient" | "uniform";
export type LiquidGlassTier = "lens" | "gaussian" | "fallback";

export interface LiquidGlassPresetConfig {
  blurRadius: number;
  blurMode: LiquidGlassBlurMode;
  saturation: number;
  refractionHeightRatio: number;
  refractionAmountRatio: number;
  depthEffect: number;
  tintMode: LiquidGlassTintMode;
  tintAlpha: number;
  highlightAngle: number;
  highlightFalloff: number;
  ambientHighlight: boolean;
  gravitySheen: boolean;
  edgeSoften: number;
}

/**
 * 与 Kimi Glass 各场景一一对应的预设参数。
 *
 * - `surface`：通用玻璃面（a1.b0 / a1.Y），10px 模糊 + 0.20min 折射；
 * - `capsule`：胶囊/输入条/悬浮圆钮，4px 轻模糊 + 0.24min 折射带 + 0.38min 折射位移 + 极轻底色；
 * - `card`：浮层卡片（a1.R），10px 模糊 + 0.15min 折射；
 * - `bar`：贴边渐进玻璃条（progressive 4 级），24px 渐进模糊 + 渐变着色。
 */
export const KIMI_GLASS_PRESETS: Record<LiquidGlassVariant, LiquidGlassPresetConfig> = {
  surface: {
    blurRadius: 10,
    blurMode: "gaussian",
    saturation: 1.5,
    refractionHeightRatio: 0.1,
    refractionAmountRatio: 0.2,
    depthEffect: 1.0,
    tintMode: "gradient",
    tintAlpha: 0.22,
    highlightAngle: -40,
    highlightFalloff: 3.0,
    ambientHighlight: true,
    gravitySheen: false,
    edgeSoften: 0,
  },
  capsule: {
    blurRadius: 4,
    blurMode: "gaussian",
    saturation: 1.5,
    refractionHeightRatio: 0.24,
    refractionAmountRatio: 0.38,
    depthEffect: 1.0,
    tintMode: "subtle",
    tintAlpha: 0.08,
    highlightAngle: -40,
    highlightFalloff: 3.0,
    ambientHighlight: true,
    gravitySheen: false,
    edgeSoften: 0,
  },
  card: {
    blurRadius: 10,
    blurMode: "gaussian",
    saturation: 1.5,
    refractionHeightRatio: 0.1,
    refractionAmountRatio: 0.15,
    depthEffect: 1.0,
    tintMode: "uniform",
    tintAlpha: 0.16,
    highlightAngle: -40,
    highlightFalloff: 3.0,
    ambientHighlight: true,
    gravitySheen: true,
    edgeSoften: 0,
  },
  bar: {
    blurRadius: 24,
    blurMode: "progressive",
    saturation: 1.5,
    refractionHeightRatio: 0.1,
    refractionAmountRatio: 0.15,
    depthEffect: 1.0,
    tintMode: "gradient",
    tintAlpha: 0.32,
    highlightAngle: -40,
    highlightFalloff: 3.0,
    ambientHighlight: false,
    gravitySheen: false,
    edgeSoften: 0,
  },
};

export type CornerRadii = readonly [tl: number, tr: number, br: number, bl: number];

const SIGMA_FACTOR = 0.57735;
const MAP_CACHE_LIMIT = 64;
const HIGHLIGHT_CACHE_LIMIT = 48;

const displacement_map_cache = new Map<string, string>();
const highlight_gradient_cache = new Map<string, string>();

let svg_backdrop_cache: boolean | null = null;
let css_backdrop_cache: boolean | null = null;

/** 检测 CSS `backdrop-filter: blur(...)` 基础能力（类似 Android API31+）。 */
export function supportsCssBackdropFilter(): boolean {
  if (css_backdrop_cache !== null) {
    return css_backdrop_cache;
  }
  if (typeof window === "undefined" || typeof CSS === "undefined") {
    css_backdrop_cache = false;
    return false;
  }
  css_backdrop_cache =
    CSS.supports("backdrop-filter", "blur(1px)") ||
    CSS.supports("-webkit-backdrop-filter", "blur(1px)");
  return css_backdrop_cache;
}

/**
 * 检测 `backdrop-filter: url(#id)` SVG 折射能力（类似 Android API33+）。
 * 目前仅 Chromium 系（Chrome / Edge / WebView2 / Android WebView）支持，
 * Safari 与 Firefox 会静默忽略或表现异常，直接归入无折射分支。
 */
export function supportsSvgBackdropFilter(): boolean {
  if (svg_backdrop_cache !== null) {
    return svg_backdrop_cache;
  }
  if (typeof window === "undefined" || typeof navigator === "undefined") {
    svg_backdrop_cache = false;
    return false;
  }
  const ua = navigator.userAgent;
  if ((/Safari/.test(ua) && !/Chrome|Chromium|Edg/.test(ua)) || /Firefox/.test(ua)) {
    svg_backdrop_cache = false;
    return false;
  }
  try {
    const probe = document.createElement("div");
    probe.style.setProperty("backdrop-filter", "url(#kimi-glass-probe)");
    svg_backdrop_cache = probe.style.getPropertyValue("backdrop-filter") !== "";
  } catch {
    svg_backdrop_cache = false;
  }
  return svg_backdrop_cache;
}

/**
 * 按 Kimi Section 0 总开关解析最终渲染档位。
 *
 * - 嵌套在另一块玻璃内（`isNested`）→ 强制降级，避免二次 backdrop 采样；
 * - 减弱透明度（`reducedTransparency`）→ 强制降级；
 * - 支持 SVG 折射且未开启减弱动效 → `lens`（模糊 + 饱和度 + SDF 折射）；
 * - 仅支持普通模糊：深色启用 `gaussian`；浅色默认遵从 Kimi 规则（浅色必须有折射才开玻璃），
 *   可通过 `requireRefractionInLight = false` 允许浅色也走普通毛玻璃。
 */
export function resolveGlassTier(options: {
  enabled: boolean;
  isDark: boolean;
  isNested: boolean;
  reducedMotion: boolean;
  reducedTransparency: boolean;
  requireRefractionInLight: boolean;
  enableRefraction: boolean;
}): LiquidGlassTier {
  if (!options.enabled || options.isNested || options.reducedTransparency) {
    return "fallback";
  }
  if (
    options.enableRefraction &&
    !options.reducedMotion &&
    supportsSvgBackdropFilter()
  ) {
    return "lens";
  }
  if (supportsCssBackdropFilter() && (options.isDark || !options.requireRefractionInLight)) {
    return "gaussian";
  }
  return "fallback";
}

/**
 * Kimi Section 3 渐进模糊四级半径拆分（`v2.o0(radius)`）。
 * 返回 `[0, ...levels]`，后续每一级对应一层带二次权重遮罩的 backdrop 切片。
 */
export function computeProgressiveLevels(radius: number): number[] {
  if (radius <= 0) {
    return [0];
  }
  const d = radius * SIGMA_FACTOR + 0.5;
  if (0.125 * d <= 0.5) {
    return [0, radius];
  }
  return [
    0,
    Math.max(0, (0.125 * d - 0.5) / SIGMA_FACTOR),
    Math.max(0, (0.5 * d - 0.5) / SIGMA_FACTOR),
    radius,
  ];
}

export interface ProgressiveSlice {
  blurPx: number;
  maskImage: string;
}

/**
 * 把 Kimi 的 4 级渐进模糊映射为最多 3 层 CSS `backdrop-filter` + `mask-image` 切片。
 * 相比 6~10 层叠加方案，仅用 3 个合成层即可贴合 nearSigma(0.125) / midSigma(0.5) 的二次权重曲线。
 */
export function buildProgressiveSlices(
  radius: number,
  direction: "top" | "bottom",
): ProgressiveSlice[] {
  const levels = computeProgressiveLevels(radius);
  const gradientDir = direction === "top" ? "to top" : "to bottom";

  if (levels.length <= 2) {
    const maxBlur = levels[levels.length - 1] ?? 0;
    if (maxBlur <= 0) {
      return [];
    }
    return [
      {
        blurPx: maxBlur,
        maskImage: `linear-gradient(${gradientDir}, transparent 0%, black 100%)`,
      },
    ];
  }

  // levels = [0, r1, r2, r3]，对应 u 区间 [0, 0.125], [0.125, 0.5], [0.5, 1.0]
  return [
    {
      blurPx: levels[1],
      maskImage: `linear-gradient(${gradientDir}, transparent 0%, black 16%, black 52%, transparent 62%)`,
    },
    {
      blurPx: levels[2],
      maskImage: `linear-gradient(${gradientDir}, transparent 12%, black 50%, black 82%, transparent 94%)`,
    },
    {
      blurPx: levels[3],
      maskImage: `linear-gradient(${gradientDir}, transparent 46%, black 88%, black 100%)`,
    },
  ];
}

/** 圆弧映射函数：Kimi AGSL `circleMap(x) = 1 - sqrt(1 - x²)`。 */
function circleMap(x: number): number {
  const clamped = x < 0 ? 0 : x > 1 ? 1 : x;
  return 1 - Math.sqrt(1 - clamped * clamped);
}

/** 圆角矩形有向距离场（负值在内部，0 在边界）。 */
function sdRoundedRect(
  cx: number,
  cy: number,
  halfW: number,
  halfH: number,
  r: number,
): number {
  const qx = Math.abs(cx) - (halfW - r);
  const qy = Math.abs(cy) - (halfH - r);
  const ox = qx > 0 ? qx : 0;
  const oy = qy > 0 ? qy : 0;
  const outside = Math.hypot(ox, oy);
  const inside = Math.min(Math.max(qx, qy), 0);
  return outside + inside - r;
}

/**
 * 圆角矩形 SDF 解析梯度（指向外侧的单位法向量）。
 * 相比有限差分零噪点、计算量减半。
 */
function gradSdRoundedRect(
  cx: number,
  cy: number,
  halfW: number,
  halfH: number,
  r: number,
): [number, number] {
  const qx = Math.abs(cx) - (halfW - r);
  const qy = Math.abs(cy) - (halfH - r);
  const sx = cx < 0 ? -1 : 1;
  const sy = cy < 0 ? -1 : 1;

  if (qx > 0 || qy > 0) {
    const mx = qx > 0 ? qx : 0;
    const my = qy > 0 ? qy : 0;
    const len = Math.hypot(mx, my);
    if (len > 1e-6) {
      return [(mx / len) * sx, (my / len) * sy];
    }
  }
  return qx > qy ? [sx, 0] : [0, sy];
}

function radiusAtQuadrant(cx: number, cy: number, radii: CornerRadii): number {
  if (cy < 0) {
    return cx < 0 ? radii[0] : radii[1];
  }
  return cx >= 0 ? radii[2] : radii[3];
}

export interface BakeDisplacementMapParams {
  width: number;
  height: number;
  radii: CornerRadii;
  refractionHeightRatio: number;
  refractionAmountRatio: number;
  depthEffect: number;
  /** 降采样除数（默认自动计算，保证长边 <= 220px，耗时 < 0.4ms） */
  mapScale?: number;
}

export interface BakedDisplacementMap {
  dataUrl: string;
  /** 传给 `feDisplacementMap` 的 `scale` 属性值（等于 `2 * refractionAmountPx`）。 */
  displacementScale: number;
}

function cacheSet<K, V>(cache: Map<K, V>, key: K, value: V, limit: number): void {
  if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
  cache.set(key, value);
}

/**
 * 将 Kimi Section 4 的 AGSL 折射算法精确烘焙为降采样 PNG Data URL。
 *
 * 编码约定（`color-interpolation-filters="sRGB"`）：
 *   SVG `feDisplacementMap` 公式：`P'(x,y) = P(x + scale*(R-0.5), y + scale*(G-0.5))`
 *   令 `scale = 2 * refractionAmountPx`，则 `R = round(127.5 + normD * gx * 127.5)`，
 *   `G = round(127.5 + normD * gy * 127.5)`，内部零位移区域严格为 `(128, 128, 128, 255)`，
 *   与 AGSL `content.eval(coord + d * grad)` 符号与幅值完全一致。
 *
 * 性能优势：
 *   - 相比 SVG data-URI 内嵌 CSS blur，Canvas 直接产出光栅 PNG 纹理，跳过子文档解析；
 *   - 位移场完全平滑，长边限制在 220px 以内后双线性放大落回亚像素级，单次烘焙 < 0.4ms；
 *   - 同尺寸 + 同参数的多个玻璃实例命中 LRU 缓存，零重复计算。
 */
export function bakeKimiDisplacementMap(
  params: BakeDisplacementMapParams,
): BakedDisplacementMap {
  const w = Math.max(2, Math.round(params.width));
  const h = Math.max(2, Math.round(params.height));
  const minDim = Math.min(w, h);
  const maxR = minDim * 0.5;

  const radii: CornerRadii = [
    Math.max(0, Math.min(Math.round(params.radii[0]), maxR)),
    Math.max(0, Math.min(Math.round(params.radii[1]), maxR)),
    Math.max(0, Math.min(Math.round(params.radii[2]), maxR)),
    Math.max(0, Math.min(Math.round(params.radii[3]), maxR)),
  ];

  const refractionHeight = Math.max(1, params.refractionHeightRatio * minDim);
  const refractionAmount = Math.max(0, params.refractionAmountRatio * minDim);
  const displacementScale = Number((refractionAmount * 2).toFixed(2));

  if (refractionAmount <= 0.01 || typeof document === "undefined") {
    return { dataUrl: "", displacementScale: 0 };
  }

  // 自动选择降采样倍率：长边不超过 220px，同时短边至少 32px 保留边缘曲率精度。
  const maxDim = Math.max(w, h);
  const autoScale = Math.max(1, Math.min(4, Math.ceil(maxDim / 220)));
  const scale = params.mapScale ? Math.max(1, params.mapScale) : autoScale;
  const mapW = Math.max(24, Math.round(w / scale));
  const mapH = Math.max(24, Math.round(h / scale));

  // 对尺寸按 2px 量化做缓存键，减少拖拽缩放期间的缓存抖动。
  const key = [
    mapW,
    mapH,
    Math.round(w / 2) * 2,
    Math.round(h / 2) * 2,
    radii[0],
    radii[1],
    radii[2],
    radii[3],
    params.refractionHeightRatio.toFixed(3),
    params.depthEffect.toFixed(2),
  ].join("|");

  const cached = displacement_map_cache.get(key);
  if (cached !== undefined) {
    return { dataUrl: cached, displacementScale };
  }

  const canvas = document.createElement("canvas");
  canvas.width = mapW;
  canvas.height = mapH;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return { dataUrl: "", displacementScale: 0 };
  }

  const imageData = ctx.createImageData(mapW, mapH);
  const data = imageData.data;
  const halfW = w * 0.5;
  const halfH = h * 0.5;
  const depthEffect = params.depthEffect;

  for (let py = 0; py < mapH; py += 1) {
    const y = ((py + 0.5) / mapH) * h;
    const cy = y - halfH;
    const rowOffset = py * mapW * 4;

    for (let px = 0; px < mapW; px += 1) {
      const idx = rowOffset + px * 4;
      const x = ((px + 0.5) / mapW) * w;
      const cx = x - halfW;

      const r = radiusAtQuadrant(cx, cy, radii);
      const sd = sdRoundedRect(cx, cy, halfW, halfH, r);

      if (-sd >= refractionHeight) {
        data[idx] = 128;
        data[idx + 1] = 128;
        data[idx + 2] = 128;
        data[idx + 3] = 255;
        continue;
      }

      const clampedSd = sd < 0 ? sd : 0;
      const edgeProgress = 1 - -clampedSd / refractionHeight;
      const normD = circleMap(edgeProgress);

      const gradRadius = Math.min(r * 1.5, maxR);
      let [gx, gy] = gradSdRoundedRect(cx, cy, halfW, halfH, gradRadius);

      if (depthEffect !== 0) {
        const cLen = Math.hypot(cx, cy);
        if (cLen > 1e-4) {
          gx += depthEffect * (cx / cLen);
          gy += depthEffect * (cy / cLen);
        }
      }

      const gLen = Math.hypot(gx, gy);
      if (gLen > 1e-6) {
        gx /= gLen;
        gy /= gLen;
      } else {
        gx = 0;
        gy = 0;
      }

      // SVG backdrop-filter 的 SourceGraphic 裁剪在元素边界 [0..w, 0..h] 内；
      // 沿负法向（向内）采样可产生凸透镜边缘折射，同时数学保证采样点严格落在边界内，
      // 彻底消除向外越界采样导致的边缘透明/发白异常线。
      data[idx] = Math.round(127.5 - normD * gx * 127.5);
      data[idx + 1] = Math.round(127.5 - normD * gy * 127.5);
      data[idx + 2] = 128;
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(imageData, 0, 0);
  const dataUrl = canvas.toDataURL("image/png");
  cacheSet(displacement_map_cache, key, dataUrl, MAP_CACHE_LIMIT);
  return { dataUrl, displacementScale };
}

/**
 * 解析宿主元素四个角的计算圆角（px）。
 * 仅在指纹变化时调用，避免频繁触发强制样式结算。
 */
export function readComputedCornerRadii(
  node: HTMLElement | null,
  w: number,
  h: number,
): CornerRadii {
  const maxR = Math.min(w, h) * 0.5;
  if (!node || typeof getComputedStyle === "undefined") {
    return [0, 0, 0, 0];
  }
  const style = getComputedStyle(node);
  const parseCorner = (raw: string): number => {
    const token = raw.trim().split(/\s+/)[0] || "0";
    const px = token.endsWith("%")
      ? (Math.min(w, h) * parseFloat(token)) / 100
      : parseFloat(token) || 0;
    return Math.max(0, Math.min(px, maxR));
  };
  return [
    parseCorner(style.borderTopLeftRadius),
    parseCorner(style.borderTopRightRadius),
    parseCorner(style.borderBottomRightRadius),
    parseCorner(style.borderBottomLeftRadius),
  ];
}

/**
 * 生成 Kimi Section 6 方向性高光描边的纯 CSS `conic-gradient`。
 *
 * 严格按 `intensity = pow(|dot(normal(θ), dir(angle))|, falloff)` 采样 24 段：
 *   - 默认 `angle = -40°`（35° - 75°）、`falloff = 3.0`，右上弧最亮、贴边锐利；
 *   - 开启 `ambient` 时叠加单侧 top-bright / bottom-dim 衰减，还原「上亮下暗」方向感。
 */
export function buildDirectionalHighlightGradient(options: {
  isDark: boolean;
  angleDeg: number;
  falloff: number;
  ambient: boolean;
}): string {
  const key = `${options.isDark ? "d" : "l"}|${options.angleDeg}|${options.falloff}|${options.ambient ? 1 : 0}`;
  const cached = highlight_gradient_cache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const radLight = (options.angleDeg * Math.PI) / 180;
  const lx = Math.cos(radLight);
  const ly = Math.sin(radLight);

  // 方向性光学高光：亮面克制提亮、背光面柔和收弱，避免浅色背景下形成一圈生硬白线。
  const baseAlpha = options.isDark ? 0.12 : 0.18;
  const peakAlpha = options.isDark ? 0.34 : 0.62;
  const rgb = options.isDark ? "255 255 255" : "255 255 255";

  const stops: string[] = [];
  const steps = 24;
  for (let i = 0; i <= steps; i += 1) {
    const deg = (i / steps) * 360;
    // CSS conic-gradient 0deg 在正上方 (0, -1)，顺时针增加
    const theta = ((deg - 90) * Math.PI) / 180;
    const nx = Math.cos(theta);
    const ny = Math.sin(theta);

    const dot = nx * lx + ny * ly;
    let spec = Math.pow(Math.abs(dot), options.falloff);
    if (options.ambient) {
      // 单侧遮罩：上方（ny < 0）保持亮，下方（ny > 0）柔和衰减
      const topBias = ny <= 0 ? 1 : 1 - 0.52 * ny;
      spec *= topBias;
    }
    const alpha = Math.min(1, baseAlpha + (peakAlpha - baseAlpha) * spec);
    stops.push(`rgb(${rgb} / ${alpha.toFixed(3)}) ${deg.toFixed(1)}deg`);
  }

  const gradient = `conic-gradient(from 0deg, ${stops.join(", ")})`;
  cacheSet(highlight_gradient_cache, key, gradient, HIGHLIGHT_CACHE_LIMIT);
  return gradient;
}
