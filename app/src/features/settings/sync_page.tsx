import { UnavailableNote } from "@/shared/ui/unavailable_note";

const PLANNED_SYNC_METHODS = [
  "局域网 P2P 自动发现：同一网络内设备直接同步",
  "服务器中继兜底：跨网络时通过中继服务转发",
  "记录级增量：只传输变更的记录，不整库覆盖",
];

export function SyncPage() {
  return (
    <div className="mx-auto w-full max-w-[880px]">
      <section className="rounded-panel border border-line bg-bg p-5 shadow-card md:p-6">
        <div className="flex flex-col gap-1">
          <h2 className="text-[15px] font-medium tracking-[-0.01em] text-fg">同步</h2>
          <p className="text-[12px] text-muted">在设备之间同步会话与设置。</p>
        </div>

        <ul className="mt-4 divide-y divide-line/70">
          {PLANNED_SYNC_METHODS.map((item) => (
            <li key={item} className="flex items-start gap-2.5 py-2.5 text-[13px] text-fg">
              <span className="mt-[7px] size-1 shrink-0 rounded-full bg-accent" />
              <span className="min-w-0">{item}</span>
            </li>
          ))}
        </ul>

        <UnavailableNote
          phase="第三阶段"
          description="当前版本不提供任何同步开关或账号入口。"
          className="mt-4"
        />
      </section>
    </div>
  );
}
