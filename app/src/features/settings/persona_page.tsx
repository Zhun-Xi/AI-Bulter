import { UnavailableNote } from "@/shared/ui/unavailable_note";

const PLANNED_PERSONA_SECTIONS = [
  "身份：助手的角色设定与自我介绍",
  "性格：稳定的行为倾向与情绪基调",
  "语气：称呼、句长、用词与口头禅",
  "边界与禁则：不可越过的行为约束",
  "用户背景：称呼、偏好与长期信息",
  "兼容 SillyTavern V2 人格卡导入",
];

export function PersonaPage() {
  return (
    <div className="mx-auto w-full max-w-[880px]">
      <section className="rounded-panel border border-line bg-bg p-5 shadow-card md:p-6">
        <div className="flex flex-col gap-1">
          <h2 className="text-[15px] font-medium tracking-[-0.01em] text-fg">人格</h2>
          <p className="text-[12px] text-muted">
            为助手定义稳定的表达风格与行为倾向。
          </p>
        </div>

        <ul className="mt-4 divide-y divide-line/70">
          {PLANNED_PERSONA_SECTIONS.map((item) => (
            <li key={item} className="flex items-start gap-2.5 py-2.5 text-[13px] text-fg">
              <span className="mt-[7px] size-1 shrink-0 rounded-full bg-accent" />
              <span className="min-w-0">{item}</span>
            </li>
          ))}
        </ul>

        <UnavailableNote
          phase="第三阶段"
          description="人格卡片会与记忆召回一起接入提示词装配。当前页面不提供任何配置项或开关。"
          className="mt-4"
        />
      </section>
    </div>
  );
}
