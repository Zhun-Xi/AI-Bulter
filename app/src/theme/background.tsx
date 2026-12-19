/**
 * 全屏渐变背景层。
 *
 * 放在应用壳最底层、永远铺满视口；切换页面时它不动，所以翻页不会出现
 * 「背景跟着跳一下」。三套主题各自的渐变由 CSS 变量给出。
 *
 * 性能上刻意不用 blur / backdrop-filter：低端 WebView 上全屏模糊会让合成层
 * 开销陡增，滚动帧率明显下降。
 */
export function ThemeBackground() {
  return (
    <div aria-hidden="true" className="theme-background">
      <div className="theme-background__glow" />
    </div>
  );
}
