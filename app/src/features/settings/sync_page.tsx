import { UnavailableNote } from "@/ui/primitives/feedback";
import { GroupCard, GroupLabel } from "@/ui/primitives/surface";
import { SettingsDetailLayout } from "./settings_page";

const PLANNED_ITEMS = [
  "局域网 P2P 自动发现",
  "服务器中继兜底",
  "记录级增量同步",
];

/** 同步：规划中，暂不提供表单。 */
export function SyncPage() {
  return (
    <SettingsDetailLayout title="同步" description="在设备之间同步会话与设置。">
      <section className="flex flex-col gap-2">
        <GroupLabel>规划中的能力</GroupLabel>
        <GroupCard className="px-4 py-3">
          <ul className="flex list-disc flex-col gap-1.5 pl-4 text-[13.5px] leading-relaxed text-fg-soft">
            {PLANNED_ITEMS.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </GroupCard>
      </section>

      <UnavailableNote description="跨设备同步正在准备中，上线后可在这里管理同步方式与已连接设备。" />
    </SettingsDetailLayout>
  );
}
