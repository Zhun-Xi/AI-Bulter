import { UnavailableNote } from "@/ui/primitives/feedback";
import { GroupCard, GroupLabel } from "@/ui/primitives/surface";
import { SettingsDetailLayout } from "./settings_page";

const PLANNED_ITEMS = [
  "身份：助手是谁、叫什么",
  "性格：稳定的表达倾向",
  "语气：用词与句式的偏好",
  "边界与禁则：哪些事不主动做",
  "用户背景：让助手更懂你的固定信息",
  "兼容 SillyTavern V2 人格卡导入",
];

/** 人格：规划中，暂不提供表单。 */
export function PersonaPage() {
  return (
    <SettingsDetailLayout title="人格" description="为助手定义稳定的表达风格与行为倾向。">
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

      <UnavailableNote description="人格设置正在打磨中，上线后可在这里定义助手的角色、语气与行为边界。" />
    </SettingsDetailLayout>
  );
}
