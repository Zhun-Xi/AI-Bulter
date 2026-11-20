/**
 * 记忆管理页的示例数据。
 * 仅用于阶段一的界面评审，不写入数据库，也不参与真实记忆召回。
 */

export type MockCognitionType = "world" | "personal" | "episodic" | "intent" | "procedural";

export type MockMemorySource = "dialog" | "document" | "qq";

export interface MockMemoryRecord {
  id: string;
  content: string;
  cognitionType: MockCognitionType;
  person: string;
  place: string | null;
  source: MockMemorySource;
  isActive: boolean;
  /** 已失效时指向替代它的新记忆 id。 */
  replacedBy: string | null;
  rawExcerpt: string;
  occurredAt: number;
  createdAt: number;
}

export const COGNITION_TYPE_LABELS: Record<MockCognitionType, string> = {
  world: "世界知识",
  personal: "个人知识",
  episodic: "情景知识",
  intent: "意图及任务",
  procedural: "程序知识",
};

export const SOURCE_LABELS: Record<MockMemorySource, string> = {
  dialog: "对话",
  document: "文档",
  qq: "QQ",
};

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_NOW = Date.now();

function daysAgo(days: number): number {
  return BASE_NOW - Math.round(days * DAY_MS);
}

export const MOCK_MEMORY_RECORDS: MockMemoryRecord[] = [
  {
    id: "mock-mem-01",
    content: "杭州的梅雨季通常在 6 月中旬到 7 月上旬，湿度长期高于 80%，衣物容易返潮。",
    cognitionType: "world",
    person: "林晚",
    place: "杭州",
    source: "document",
    isActive: true,
    replacedBy: null,
    rawExcerpt:
      "来源文件：气象笔记.pdf\n「杭州梅雨季通常自 6 月中旬开始，持续到 7 月上旬，相对湿度长期高于 80%。」",
    occurredAt: daysAgo(6),
    createdAt: daysAgo(6),
  },
  {
    id: "mock-mem-02",
    content: "林晚对花生过敏，外出就餐时需要先确认菜品与用油是否含花生。",
    cognitionType: "personal",
    person: "林晚",
    place: "家",
    source: "dialog",
    isActive: true,
    replacedBy: null,
    rawExcerpt:
      "用户：我花生过敏挺严重的，点菜得帮我留意。\n助手：已记录：林晚对花生过敏，外出就餐需要确认菜品与用油。",
    occurredAt: daysAgo(2),
    createdAt: daysAgo(2),
  },
  {
    id: "mock-mem-03",
    content: "林晚的常用邮箱是 linwan@example.com。",
    cognitionType: "personal",
    person: "林晚",
    place: null,
    source: "dialog",
    isActive: false,
    replacedBy: "mock-mem-09",
    rawExcerpt:
      "用户：以后发资料用 linwan@example.com。\n助手：已记录该邮箱。",
    occurredAt: daysAgo(45),
    createdAt: daysAgo(45),
  },
  {
    id: "mock-mem-04",
    content: "周三项目评审会上，陈默确认下一版原型在 11 月底前交付。",
    cognitionType: "episodic",
    person: "陈默",
    place: "公司会议室",
    source: "dialog",
    isActive: true,
    replacedBy: null,
    rawExcerpt:
      "陈默：这版原型 11 月底前给我就行，来得及。\n助手：已记录评审结论与交付时间。",
    occurredAt: daysAgo(5),
    createdAt: daysAgo(5),
  },
  {
    id: "mock-mem-05",
    content: "计划下周整理记忆筛选的交互稿，并补充失效记忆的处理说明。",
    cognitionType: "intent",
    person: "我",
    place: null,
    source: "dialog",
    isActive: true,
    replacedBy: null,
    rawExcerpt:
      "用户：下周先把记忆筛选的交互稿画出来，顺便写清楚失效怎么处理。\n助手：已记录为待办意图。",
    occurredAt: daysAgo(1),
    createdAt: daysAgo(1),
  },
  {
    id: "mock-mem-06",
    content: "报销流程：先在内部系统提交发票照片，由直属主管审批，财务每月 15 日统一打款。",
    cognitionType: "procedural",
    person: "苏禾",
    place: "公司",
    source: "document",
    isActive: true,
    replacedBy: null,
    rawExcerpt:
      "来源文件：行政手册-报销.md\n「1. 内部系统提交发票照片；2. 直属主管审批；3. 财务每月 15 日统一打款。」",
    occurredAt: daysAgo(12),
    createdAt: daysAgo(12),
  },
  {
    id: "mock-mem-07",
    content: "周砚常去的咖啡馆在静安寺附近，周二闭店休息。",
    cognitionType: "world",
    person: "周砚",
    place: "上海",
    source: "qq",
    isActive: true,
    replacedBy: null,
    rawExcerpt:
      "QQ 聊天记录 · 周砚\n「静安寺那家咖啡馆周二休息，别白跑一趟。」",
    occurredAt: daysAgo(9),
    createdAt: daysAgo(9),
  },
  {
    id: "mock-mem-08",
    content: "上个月和苏禾在西湖边散步，她说想开始学摄影。",
    cognitionType: "episodic",
    person: "苏禾",
    place: "西湖",
    source: "qq",
    isActive: true,
    replacedBy: null,
    rawExcerpt:
      "QQ 聊天记录 · 苏禾\n「上次在西湖边说的，我打算认真学一下摄影。」",
    occurredAt: daysAgo(25),
    createdAt: daysAgo(25),
  },
  {
    id: "mock-mem-09",
    content: "林晚的新邮箱是 wan.lin@example.com，旧邮箱已停用。",
    cognitionType: "personal",
    person: "林晚",
    place: null,
    source: "dialog",
    isActive: true,
    replacedBy: null,
    rawExcerpt:
      "用户：邮箱换了，以后用 wan.lin@example.com，旧的不用了。\n助手：已更新常用邮箱。",
    occurredAt: daysAgo(3),
    createdAt: daysAgo(3),
  },
  {
    id: "mock-mem-10",
    content: "项目组约定每周三下午三点同步进度，会议记录放在共享文档里。",
    cognitionType: "world",
    person: "陈默",
    place: "杭州",
    source: "document",
    isActive: true,
    replacedBy: null,
    rawExcerpt:
      "来源文件：项目协作约定.docx\n「每周三 15:00 进度同步，会议记录统一归档到共享文档。」",
    occurredAt: daysAgo(18),
    createdAt: daysAgo(18),
  },
  {
    id: "mock-mem-11",
    content: "计划本周完成记忆页筛选原型，周末前交付评审。",
    cognitionType: "intent",
    person: "我",
    place: null,
    source: "dialog",
    isActive: false,
    replacedBy: "mock-mem-05",
    rawExcerpt:
      "用户：这周把记忆页筛选做出来，周末评审。\n助手：已记录该计划。",
    occurredAt: daysAgo(20),
    createdAt: daysAgo(20),
  },
  {
    id: "mock-mem-12",
    content: "出差预订流程：先在差旅系统选航班，主管审批后由行政统一出票。",
    cognitionType: "procedural",
    person: "周砚",
    place: "上海",
    source: "document",
    isActive: true,
    replacedBy: null,
    rawExcerpt:
      "来源文件：差旅说明.pdf\n「员工在差旅系统选航班 → 直属主管审批 → 行政统一出票。」",
    occurredAt: daysAgo(60),
    createdAt: daysAgo(60),
  },
];
