import { UnavailableNote } from "@/shared/ui/unavailable_note";

const PLANNED_MCP_CAPABILITIES = ["记忆", "日历", "闹钟", "通讯录", "邮件", "备忘录"];

export function McpPage() {
  return (
    <div className="mx-auto w-full max-w-[880px]">
      <section className="rounded-panel border border-line bg-bg p-5 shadow-card md:p-6">
        <div className="flex flex-col gap-1">
          <h2 className="text-[15px] font-medium tracking-[-0.01em] text-fg">MCP</h2>
          <p className="text-[12px] text-muted">
            接入工具与数据源，扩展助手可执行的能力。
          </p>
        </div>

        <ul className="mt-4 divide-y divide-line/70">
          {PLANNED_MCP_CAPABILITIES.map((item) => (
            <li key={item} className="flex items-start gap-2.5 py-2.5 text-[13px] text-fg">
              <span className="mt-[7px] size-1 shrink-0 rounded-full bg-accent" />
              <span className="min-w-0">{item}</span>
            </li>
          ))}
        </ul>

        <UnavailableNote
          phase="第二阶段与第三阶段"
          description="MCP 机制在第二阶段落地，外部应用 MCP 在第三阶段接入。当前页面不提供启停开关。"
          className="mt-4"
        />
      </section>
    </div>
  );
}
