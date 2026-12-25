import { memo, useEffect, useRef, type RefObject } from "react";
import {
  bakeKimiDisplacementMap,
  readComputedCornerRadii,
} from "./liquid_glass_math";

export interface LiquidGlassFilterProps {
  /** 滤镜 DOM id：表面在 `backdrop-filter` 里以 `url(#id)` 引用。 */
  id: string;
  /** 是否激活折射分支；关闭时不挂载观测与烘焙逻辑。 */
  enabled?: boolean;
  /** 可选外部宿主引用：不传时默认以父元素作为量尺（与 ReinGlassFilter 同约定）。 */
  targetRef?: RefObject<HTMLElement | null>;
  /** 仅参与重烘指纹（例如圆角类或 prop 变化时触发重新读取计算样式）。 */
  radiusKey?: string | number;
  /** 边缘折射带高度占短边比例，Kimi 默认 0.10。 */
  refractionHeightRatio?: number;
  /** 最大折射位移占短边比例，Kimi 通用/胶囊 0.20，卡片 0.15。 */
  refractionAmountRatio?: number;
  /** 中心深度偏置，Kimi 默认 1.0。 */
  depthEffect?: number;
  /** 位移贴图降采样倍率；不传时按尺寸自动计算。 */
  mapScale?: number;
  /** 可选尾部微柔化（px）；默认 0（模糊已由前置硬件 blur 完成，省掉一次 SVG blur）。 */
  edgeSoften?: number;
}

/** 写入前先比旧值：SVG 属性写一次就会触发 Chromium 滤镜链失效重算。 */
function writeAttr(node: Element, name: string, value: string): void {
  if (node.getAttribute(name) !== value) {
    node.setAttribute(name, value);
  }
}

/**
 * Kimi 液态玻璃的独立「折射滤镜定义」。
 *
 * 与 `ReinGlassFilter.vue` 保持同一架构边界：滤镜与表面拆开，既可由
 * `LiquidGlassSurface` 内部挂载，也可通过 `targetRef` 借给任意已有悬浮条/输入条。
 *
 * 性能优化：
 *   - 高斯模糊与饱和度交给前置 CSS `backdrop-filter: blur() saturate()`（原生 GPU 合成）；
 *   - 本 SVG 链只保留 `feImage` + `feDisplacementMap` 两个原语（可选 0 成本跳过 `feGaussianBlur`）；
 *   - 位移贴图由 Kimi 精确 SDF 算法烘焙为降采样 PNG 并 LRU 缓存；
 *   - `ResizeObserver` + `requestAnimationFrame` 合帧，且写入前做指纹守卫与属性 diff。
 */
export const LiquidGlassFilter = memo(function LiquidGlassFilter({
  id,
  enabled = true,
  targetRef,
  radiusKey = "",
  refractionHeightRatio = 0.1,
  refractionAmountRatio = 0.2,
  depthEffect = 1.0,
  mapScale,
  edgeSoften = 0,
}: LiquidGlassFilterProps) {
  const svg_ref = useRef<SVGSVGElement | null>(null);
  const fe_image_ref = useRef<SVGFEImageElement | null>(null);
  const fe_displace_ref = useRef<SVGFEDisplacementMapElement | null>(null);
  const fe_blur_ref = useRef<SVGFEGaussianBlurElement | null>(null);

  const last_fingerprint_ref = useRef("");
  const last_img_node_ref = useRef<Element | null>(null);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const resolveHost = (): HTMLElement | null => {
      return targetRef?.current ?? svg_ref.current?.parentElement ?? null;
    };

    let raf_id = 0;
    let settle_timer = 0;

    const syncFilter = (): void => {
      const host = resolveHost();
      const img = fe_image_ref.current;
      const dm = fe_displace_ref.current;
      if (!host || !img || !dm) {
        return;
      }

      const rect = host.getBoundingClientRect();
      const w = Math.round(rect.width);
      const h = Math.round(rect.height);
      if (w < 2 || h < 2) {
        return;
      }

      const fingerprint = [
        w,
        h,
        radiusKey,
        refractionHeightRatio,
        refractionAmountRatio,
        depthEffect,
        mapScale ?? "auto",
      ].join("|");

      if (img !== last_img_node_ref.current || fingerprint !== last_fingerprint_ref.current) {
        last_img_node_ref.current = img;
        last_fingerprint_ref.current = fingerprint;

        const radii = readComputedCornerRadii(host, w, h);
        const { dataUrl, displacementScale } = bakeKimiDisplacementMap({
          width: w,
          height: h,
          radii,
          refractionHeightRatio,
          refractionAmountRatio,
          depthEffect,
          mapScale,
        });

        if (dataUrl) {
          writeAttr(img, "href", dataUrl);
          writeAttr(dm, "scale", String(displacementScale));
        } else {
          writeAttr(dm, "scale", "0");
        }
      }

      const blur_node = fe_blur_ref.current;
      if (blur_node) {
        writeAttr(blur_node, "stdDeviation", String(Math.max(0, edgeSoften)));
      }
    };

    // 尺寸连续变化（高度 morph、输入框展开、窗口拖拽）时先等尺寸稳定再重烘，
    // 避免每一帧都改写 feImage / feDisplacementMap 触发滤镜链重算。
    const schedule = (): void => {
      if (settle_timer !== 0) {
        window.clearTimeout(settle_timer);
      }
      settle_timer = window.setTimeout(() => {
        settle_timer = 0;
        if (raf_id !== 0) {
          return;
        }
        raf_id = window.requestAnimationFrame(() => {
          raf_id = 0;
          syncFilter();
        });
      }, 90);
    };

    syncFilter();

    const host = resolveHost();
    let observer: ResizeObserver | null = null;
    if (host && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedule);
      observer.observe(host);
    }

    return () => {
      observer?.disconnect();
      if (settle_timer !== 0) {
        window.clearTimeout(settle_timer);
      }
      if (raf_id !== 0) {
        window.cancelAnimationFrame(raf_id);
      }
    };
  }, [
    enabled,
    targetRef,
    radiusKey,
    refractionHeightRatio,
    refractionAmountRatio,
    depthEffect,
    mapScale,
    edgeSoften,
  ]);

  if (!enabled) {
    return null;
  }

  return (
    <svg
      ref={svg_ref}
      className="liquid-glass__defs"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <defs>
        <filter
          id={id}
          colorInterpolationFilters="sRGB"
          x="0%"
          y="0%"
          width="100%"
          height="100%"
        >
          <feImage
            ref={fe_image_ref}
            x="0"
            y="0"
            width="100%"
            height="100%"
            preserveAspectRatio="none"
            result="kimi-lens-map"
          />
          <feDisplacementMap
            ref={fe_displace_ref}
            in="SourceGraphic"
            in2="kimi-lens-map"
            xChannelSelector="R"
            yChannelSelector="G"
            scale="0"
            result="kimi-lens-out"
          />
          {edgeSoften > 0 ? (
            <feGaussianBlur
              ref={fe_blur_ref}
              in="kimi-lens-out"
              stdDeviation={edgeSoften}
            />
          ) : null}
        </filter>
      </defs>
    </svg>
  );
});
