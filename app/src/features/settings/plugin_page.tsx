import { useCallback, useEffect, useState } from "react";
import { Code2, Info, Loader2, Pencil, Plug, Plus, Trash2 } from "lucide-react";
import type {
  McpKeyValue,
  McpPluginInput,
  McpToolInfo,
  McpTransport,
  PluginCapabilityTag,
  PluginTestResult,
  PluginView,
  ProactiveServiceView,
} from "@/types/domain";
import {
  deletePlugin,
  listPlugins,
  saveMcpPlugin,
  setPluginEnabled,
  testPlugin,
} from "@/api/plugin_api";
import { listProactiveServices } from "@/api/proactive_api";
import { pick_file_paths } from "@/api/document_api";
import { importScriptPlugin } from "@/api/plugin_api";
import { isMobilePlatform } from "@/shared/lib/platform";
import { cn } from "@/shared/lib/cn";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { useAppStore } from "@/stores/app_store";
import { Button } from "@/ui/primitives/button";
import { EmptyState } from "@/ui/primitives/feedback";
import { Field, TextArea, TextInput } from "@/ui/primitives/input";
import { Switch } from "@/ui/primitives/switch";
import { Alert } from "@/ui/primitives/alert";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/ui/primitives/dialog";
import { GroupLabel } from "@/ui/primitives/surface";
import { SettingsDetailLayout } from "./settings_page";

const BUILTIN_ORDER = ["builtin-schedule", "builtin-memory", "builtin-echo", "builtin-ui", "builtin-time", "builtin-tool_search"];

const CAPABILITY_LABEL: Record<PluginCapabilityTag, string> = {
  mcpServer: "MCP 服务",
  tools: "MCP 工具",
  internalTools: "内部工具",
  dataProviders: "日程数据",
  proactiveServices: "主动服务",
};

function describeTransport(plugin: PluginView): string {
  if (plugin.source === "script") {
    return "脚本插件 · 本地脚本工具集（支持热加载，登录状态在运行时内保持）";
  }
  if (plugin.source === "builtin") {
    if (plugin.builtinProvider) {
      return `内置提供者 ${plugin.builtinProvider} · 进程内执行，不建立外部连接`;
    }
    return "内部工具 · 进程内执行（系统插件，始终启用）";
  }
  const transport = plugin.mcpTransport;
  if (!transport) {
    return "未配置传输方式";
  }
  if (transport.kind === "stdio") {
    return [transport.command, ...transport.args].join(" ").trim();
  }
  if (transport.kind === "http") {
    return transport.url;
  }
  return "进程内执行，不建立外部连接";
}

function sortPlugins(plugins: PluginView[]): PluginView[] {
  return [...plugins].sort((left, right) => {
    if (left.source !== right.source) {
      return left.source === "builtin" ? -1 : 1;
    }
    if (left.source === "builtin") {
      const left_rank = BUILTIN_ORDER.indexOf(left.id);
      const right_rank = BUILTIN_ORDER.indexOf(right.id);
      return (
        (left_rank < 0 ? BUILTIN_ORDER.length : left_rank) -
          (right_rank < 0 ? BUILTIN_ORDER.length : right_rank) ||
        left.id.localeCompare(right.id)
      );
    }
    return left.createdAt - right.createdAt;
  });
}

/** 插件管理：内置插件区 + 外部 MCP 插件区 + 只读主动服务诊断区。 */
export function PluginPage() {
  const pushToast = useAppStore((state) => state.pushToast);
  const [plugins, setPlugins] = useState<PluginView[]>([]);
  const [services, setServices] = useState<ProactiveServiceView[]>([]);
  const [is_loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [test_results, setTestResults] = useState<Record<string, PluginTestResult>>({});
  const [testing_id, setTestingId] = useState<string | null>(null);
  const [editing, setEditing] = useState<PluginView | null>(null);
  const [is_form_open, setFormOpen] = useState(false);
  const [deleting, setDeleting] = useState<PluginView | null>(null);
  const [is_deleting, setIsDeleting] = useState(false);

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const [next_plugins, next_services] = await Promise.all([
        listPlugins(),
        listProactiveServices().catch(() => []),
      ]);
      setPlugins(sortPlugins(next_plugins));
      setServices(next_services);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "加载插件失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleToggle(plugin: PluginView, enabled: boolean): Promise<void> {
    if (plugin.isSystem && !enabled) {
      return;
    }
    setPlugins((previous) =>
      previous.map((item) => (item.id === plugin.id ? { ...item, enabled } : item)),
    );
    try {
      const updated = await setPluginEnabled(plugin.id, enabled);
      setPlugins((previous) =>
        previous.map((item) => (item.id === plugin.id ? updated : item)),
      );
      pushToast(`${enabled ? "已启用" : "已停用"}「${plugin.name}」`);
    } catch (cause) {
      setPlugins((previous) =>
        previous.map((item) => (item.id === plugin.id ? { ...item, enabled: !enabled } : item)),
      );
      pushToast(cause instanceof Error ? cause.message : "更新状态失败", "error");
    }
  }

  async function handleTest(plugin: PluginView): Promise<void> {
    if (testing_id) {
      return;
    }
    setTestingId(plugin.id);
    try {
      const result = await testPlugin(plugin.id);
      setTestResults((previous) => ({ ...previous, [plugin.id]: result }));
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "测试插件失败", "error");
    } finally {
      setTestingId(null);
    }
  }

  async function handleDelete(): Promise<void> {
    if (!deleting || is_deleting) {
      return;
    }
    setIsDeleting(true);
    try {
      await deletePlugin(deleting.id);
      pushToast(`已删除插件「${deleting.name}」`);
      setDeleting(null);
      await refresh();
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "删除失败", "error");
    } finally {
      setIsDeleting(false);
    }
  }

  const mobile_platform = isMobilePlatform();

  async function handleImportScript(): Promise<void> {
    try {
      const files = await pick_file_paths({
        extensions: ["js"],
        multiple: false,
        filters: [{ name: "JavaScript 脚本", extensions: ["js"] }],
      });
      if (files.length === 0) {
        return;
      }
      const imported = await importScriptPlugin(files[0].path);
      pushToast(`已导入脚本插件「${imported.name}」`);
      await refresh();
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "导入脚本失败", "error");
    }
  }

  const builtin_plugins = plugins.filter((plugin) => plugin.source === "builtin");
  const external_plugins = plugins.filter((plugin) => plugin.source === "mcp");
  const script_plugins = plugins.filter((plugin) => plugin.source === "script");

  return (
    <SettingsDetailLayout
      title="插件"
      description="内置插件与外部 MCP 插件统一管理：启停、查看能力与工具、测试连接。"
    >
      {is_loading ? (
        <p className="py-10 text-center text-[13px] text-muted">正在加载插件…</p>
      ) : error ? (
        <div className="flex flex-col items-start gap-2 rounded-card bg-danger-soft px-4 py-3">
          <p className="text-[13px] text-danger">{error}</p>
          <Button size="sm" variant="secondary" onClick={() => void refresh()}>
            重试
          </Button>
        </div>
      ) : (
        <>
          <section className="flex flex-col gap-2">
            <GroupLabel>内置插件</GroupLabel>
            <div className="flex flex-col gap-2">
              {builtin_plugins.map((plugin) => (
                <PluginCard
                  key={plugin.id}
                  plugin={plugin}
                  is_builtin
                  test_result={test_results[plugin.id] ?? null}
                  is_testing={testing_id === plugin.id}
                  on_toggle={(enabled) => void handleToggle(plugin, enabled)}
                  on_test={() => void handleTest(plugin)}
                  on_edit={() => {
                    setEditing(plugin);
                    setFormOpen(true);
                  }}
                  on_delete={() => setDeleting(plugin)}
                />
              ))}
            </div>
          </section>

          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <GroupLabel>外部 MCP 插件</GroupLabel>
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  setEditing(null);
                  setFormOpen(true);
                }}
              >
                <Plus size={14} />
                新增 MCP 插件
              </Button>
            </div>
            <div className="flex flex-col gap-2">
              {external_plugins.map((plugin) => (
                <PluginCard
                  key={plugin.id}
                  plugin={plugin}
                  is_builtin={false}
                  test_result={test_results[plugin.id] ?? null}
                  is_testing={testing_id === plugin.id}
                  on_toggle={(enabled) => void handleToggle(plugin, enabled)}
                  on_test={() => void handleTest(plugin)}
                  on_edit={() => {
                    setEditing(plugin);
                    setFormOpen(true);
                  }}
                  on_delete={() => setDeleting(plugin)}
                />
              ))}
              {external_plugins.length === 0 ? (
                <EmptyState
                  icon={<Plug size={22} />}
                  title="还没有外部 MCP 插件"
                  description="添加 stdio 或 HTTP 服务器后，其工具会在下一次发送时提供给模型；外部 MCP 只贡献工具，不定义 UI 或主动服务。"
                />
              ) : null}
            </div>
          </section>

          {mobile_platform ? (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <GroupLabel>脚本插件</GroupLabel>
                <Button size="sm" variant="primary" onClick={() => void handleImportScript()}>
                  <Plus size={14} />
                  导入脚本文件
                </Button>
              </div>
              <div className="flex flex-col gap-2">
                {script_plugins.map((plugin) => (
                  <PluginCard
                    key={plugin.id}
                    plugin={plugin}
                    is_builtin={false}
                    kind_label="脚本"
                    test_result={test_results[plugin.id] ?? null}
                    is_testing={testing_id === plugin.id}
                    on_toggle={(enabled) => void handleToggle(plugin, enabled)}
                    on_test={() => void handleTest(plugin)}
                    on_edit={() => undefined}
                    on_delete={() => setDeleting(plugin)}
                    hide_edit
                  />
                ))}
                {script_plugins.length === 0 ? (
                  <EmptyState
                    icon={<Code2 size={22} />}
                    title="还没有脚本插件"
                    description="导入一个 .js 脚本即可注册一组工具。脚本内用 ab.tool({...}) 声明工具、ab.prompt(...) 写使用提示词、ab.onInit(fn) 做首次调用前的初始化。"
                  />
                ) : null}
              </div>
            </section>
          ) : null}

          <section className="flex flex-col gap-2">
            <GroupLabel>主动服务诊断（只读）</GroupLabel>
            <div className="flex flex-col gap-2">
              {services.length === 0 ? (
                <p className="rounded-card bg-surface/70 px-4 py-3 text-[12.5px] text-muted">
                  暂无已注册的主动服务。
                </p>
              ) : (
                services.map((service) => (
                  <div
                    key={service.id}
                    className="flex flex-col gap-1.5 rounded-card bg-surface p-4 shadow-card"
                  >
                    <div className="flex items-center gap-2">
                      <h3 className="min-w-0 flex-1 truncate text-[14.5px] font-medium text-fg">
                        {service.name}
                      </h3>
                      <span
                        className={cn(
                          "shrink-0 rounded-pill px-2 py-0.5 text-[11px]",
                          service.enabled
                            ? "bg-accent-soft text-accent"
                            : "bg-hover text-fg-soft",
                        )}
                      >
                        {service.enabled ? "已启用" : "未启用"}
                      </span>
                    </div>
                    <p className="text-[12.5px] leading-relaxed text-fg-soft">
                      {service.description}
                    </p>
                    <p className="text-[11.5px] text-muted">
                      插件 {service.pluginId} · 规则 {service.ruleCount} 条 · 数据需求{" "}
                      {service.dataKeys.join("、") || "—"} · 数据提供者{" "}
                      {service.dataProviders.join("、") || "—"}
                    </p>
                  </div>
                ))
              )}
            </div>
          </section>
        </>
      )}

      {is_form_open ? (
        <McpPluginDialog
          initial={editing}
          on_close={() => setFormOpen(false)}
          on_saved={async (name, is_new) => {
            setFormOpen(false);
            pushToast(is_new ? `已添加「${name}」` : `已保存「${name}」`);
            await refresh();
          }}
        />
      ) : null}

      <Alert
        open={deleting !== null}
        onOpenChange={(open) => !open && !is_deleting && setDeleting(null)}
        title={deleting?.source === "script" ? "删除脚本插件" : "删除 MCP 插件"}
        description={`「${deleting?.name ?? ""}」的配置会被删除，后续发送不再加载它的工具。`}
        actions={[
          {
            label: "取消",
            variant: "cancel",
            disabled: is_deleting,
            onClick: () => setDeleting(null),
          },
          {
            label: is_deleting ? "删除中…" : "删除",
            variant: "destructive",
            disabled: is_deleting,
            onClick: () => void handleDelete(),
          },
        ]}
      />
    </SettingsDetailLayout>
  );
}

function PluginCard({
  plugin,
  is_builtin,
  kind_label,
  hide_edit,
  test_result,
  is_testing,
  on_toggle,
  on_test,
  on_edit,
  on_delete,
}: {
  plugin: PluginView;
  is_builtin: boolean;
  kind_label?: string;
  hide_edit?: boolean;
  test_result: PluginTestResult | null;
  is_testing: boolean;
  on_toggle: (enabled: boolean) => void;
  on_test: () => void;
  on_edit: () => void;
  on_delete: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-card bg-surface p-4 shadow-card">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-[15px] font-medium text-fg">
          {plugin.name}
        </h3>
        {plugin.isSystem ? (
          <span className="shrink-0 rounded-pill bg-accent-soft px-2 py-0.5 text-[11px] text-accent">
            系统插件
          </span>
        ) : null}
        <span className="shrink-0 rounded-pill bg-hover px-2 py-0.5 text-[11px] text-fg-soft">
          {kind_label ?? (plugin.source === "script" ? "脚本" : is_builtin ? "内置" : "MCP")}
        </span>
        <label className="flex shrink-0 items-center gap-1.5 text-[12.5px] text-fg-soft">
          {plugin.isSystem ? "始终启用" : plugin.enabled ? "已启用" : "已停用"}
          <Switch
            aria_label={`${plugin.name} 启用开关`}
            checked={plugin.enabled}
            disabled={plugin.isSystem}
            onCheckedChange={on_toggle}
          />
        </label>
      </div>

      {plugin.description ? (
        <p className="text-[12.5px] leading-relaxed text-fg-soft">{plugin.description}</p>
      ) : null}

      <div className="flex flex-wrap gap-1.5">
        {plugin.capabilities.map((tag) => (
          <span
            key={tag}
            className="inline-flex items-center rounded-pill bg-accent-soft px-2 py-0.5 text-[11px] text-accent"
          >
            {CAPABILITY_LABEL[tag] ?? tag}
          </span>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-fg-soft">
        <span className="tabular-nums">工具 {plugin.toolCount}</span>
        <span className="tabular-nums">主动服务 {plugin.proactiveServiceCount}</span>
        {plugin.dataProviders.length > 0 ? (
          <span className="min-w-0 truncate font-mono text-[11.5px] text-muted">
            数据提供者：{plugin.dataProviders.join(" · ")}
          </span>
        ) : null}
      </div>

      <p
        title={describeTransport(plugin)}
        className="truncate font-mono text-[12px] text-muted"
      >
        {describeTransport(plugin)}
      </p>

      {is_builtin ? (
        <p className="flex items-start gap-1.5 text-[12px] leading-relaxed text-muted">
          <Info size={13} className="mt-0.5 shrink-0" />
          {plugin.isSystem
            ? "聊天流程必需的交互工具插件，不可禁用或删除。"
            : "内置插件的名称与传输配置只读；启停后下一轮工具目录立即生效。"}
        </p>
      ) : null}

      {test_result ? (
        <div
          className={cn(
            "rounded-control px-2.5 py-2 text-[12.5px]",
            test_result.ok ? "bg-accent-soft text-accent" : "bg-danger-soft text-danger",
          )}
        >
          {test_result.ok ? "测试成功" : "测试失败"} · {test_result.message}
          {test_result.latencyMs > 0 ? ` · ${test_result.latencyMs}ms` : ""}
          {test_result.ok && test_result.tools.length > 0 ? (
            <details className="mt-1">
              <summary className="cursor-pointer text-[12px]">
                共 {test_result.tools.length} 个工具 · 查看工具名
              </summary>
              <ul className="mt-1 flex flex-col gap-0.5 text-[12px]">
                {test_result.tools.map((tool: McpToolInfo) => (
                  <li key={tool.name} className="font-mono">
                    {tool.name}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" disabled={is_testing} onClick={on_test}>
          {is_testing ? (
            <>
              <Loader2 size={13} className="animate-spin" />
              测试中…
            </>
          ) : is_builtin ? (
            "测试"
          ) : plugin.source === "script" ? (
            "测试脚本"
          ) : (
            "测试连接"
          )}
        </Button>
        {is_builtin ? null : (
          <>
            {hide_edit ? null : (
            <Button size="sm" variant="ghost" onClick={on_edit}>
              <Pencil size={13} />
              编辑
            </Button>
            )}
            <Button size="sm" variant="danger" onClick={on_delete}>
              <Trash2 size={13} />
              删除
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function parseLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function toKeyValues(
  text: string,
  separator: string,
): { values: McpKeyValue[]; error: string | null } {
  const values: McpKeyValue[] = [];
  const lines = parseLines(text);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const position = line.indexOf(separator);
    if (position <= 0) {
      return {
        values: [],
        error: `第 ${index + 1} 行格式不正确，应为 ${
          separator === "=" ? "KEY=VALUE" : "Name: Value"
        }`,
      };
    }
    values.push({
      name: line.slice(0, position).trim(),
      value: line.slice(position + separator.length).trim(),
    });
  }
  return { values, error: null };
}

function McpPluginDialog({
  initial,
  on_close,
  on_saved,
}: {
  initial: PluginView | null;
  on_close: () => void;
  on_saved: (name: string, is_new: boolean) => void;
}) {
  const is_narrow = useIsNarrow();
  const pushToast = useAppStore((state) => state.pushToast);
  const initial_transport =
    initial?.mcpTransport?.kind === "stdio" || initial?.mcpTransport?.kind === "http"
      ? initial.mcpTransport
      : null;
  const [name, setName] = useState(initial?.name ?? "");
  const mobile_platform = isMobilePlatform();
  const [kind, setKind] = useState<"stdio" | "http">(
    mobile_platform
      ? "http"
      : initial_transport?.kind === "http"
        ? "http"
        : "stdio",
  );
  const [command, setCommand] = useState(
    initial_transport?.kind === "stdio" ? initial_transport.command : "",
  );
  const [args_text, setArgsText] = useState(
    initial_transport?.kind === "stdio" ? initial_transport.args.join("\n") : "",
  );
  const [env_text, setEnvText] = useState(
    initial_transport?.kind === "stdio"
      ? initial_transport.env.map((item) => `${item.name}=${item.value}`).join("\n")
      : "",
  );
  const [url, setUrl] = useState(
    initial_transport?.kind === "http" ? initial_transport.url : "",
  );
  const [headers_text, setHeadersText] = useState(
    initial_transport?.kind === "http"
      ? initial_transport.headers.map((item) => `${item.name}: ${item.value}`).join("\n")
      : "",
  );
  const [field_errors, setFieldErrors] = useState<Record<string, string>>({});
  const [is_saving, setSaving] = useState(false);

  async function handleSave(): Promise<void> {
    const errors: Record<string, string> = {};
    if (!name.trim()) {
      errors.name = "请填写插件名称";
    }
    let transport: McpTransport;
    if (kind === "stdio") {
      if (!command.trim()) {
        errors.command = "请填写启动命令";
      }
      const env = toKeyValues(env_text, "=");
      if (env.error) {
        errors.env = `环境变量${env.error}`;
      }
      if (Object.keys(errors).length > 0) {
        setFieldErrors(errors);
        return;
      }
      transport = {
        kind: "stdio",
        command: command.trim(),
        args: parseLines(args_text),
        env: env.values,
      };
    } else {
      if (!url.trim()) {
        errors.url = "请填写服务器地址";
      } else if (!/^https?:\/\//.test(url.trim())) {
        errors.url = "地址需以 http:// 或 https:// 开头";
      }
      const headers = toKeyValues(headers_text, ":");
      if (headers.error) {
        errors.headers = `请求头${headers.error}`;
      }
      if (Object.keys(errors).length > 0) {
        setFieldErrors(errors);
        return;
      }
      transport = { kind: "http", url: url.trim(), headers: headers.values };
    }

    setFieldErrors({});
    setSaving(true);
    const input: McpPluginInput = {
      id: initial?.id ?? null,
      name: name.trim(),
      transport,
      enabled: initial?.enabled ?? true,
    };
    try {
      await saveMcpPlugin(input);
      on_saved(input.name, !initial);
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "保存失败", "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && on_close()}>
      <DialogContent size="lg">
        <DialogHeader
          title={initial ? "编辑 MCP 插件" : "新增 MCP 插件"}
          description="保存前仅做格式校验，最终以服务端校验结果为准。"
        />
        <DialogBody>
          <div className="flex flex-col gap-3">
            <Field label="名称" error={field_errors.name}>
              <TextInput
                value={name}
                autoFocus={!is_narrow}
                placeholder="例如：本地文件工具"
                onChange={(event) => setName(event.target.value)}
              />
            </Field>

            <Field
              label="传输类型"
              hint={mobile_platform ? "移动端仅支持 HTTP MCP 服务器（不支持本地 stdio 子进程）。" : undefined}
            >
              <div role="radiogroup" aria-label="传输类型" className="flex gap-2">
                {(mobile_platform ? (["http"] as const) : (["stdio", "http"] as const)).map((option) => (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={kind === option}
                    onClick={() => setKind(option)}
                    className={cn(
                      "min-h-11 flex-1 rounded-control px-3 py-2 text-[14px] transition-colors",
                      kind === option
                        ? "bg-accent text-accent-fg"
                        : "bg-hover text-fg-soft hover:text-fg",
                    )}
                  >
                    {option}
                  </button>
                ))}
              </div>
            </Field>

            {kind === "stdio" ? (
              <>
                <Field
                  label="启动命令"
                  error={field_errors.command}
                  hint="例如 npx、node、python，需在系统 PATH 中可执行。"
                >
                  <TextInput
                    value={command}
                    placeholder="npx"
                    onChange={(event) => setCommand(event.target.value)}
                  />
                </Field>
                <Field label="参数" hint="一行一个参数，可留空。">
                  <TextArea
                    value={args_text}
                    rows={3}
                    placeholder={"-y\n@modelcontextprotocol/server-echo"}
                    onChange={(event) => setArgsText(event.target.value)}
                  />
                </Field>
                <Field
                  label="环境变量"
                  error={field_errors.env}
                  hint="一行一个 KEY=VALUE，可留空。"
                >
                  <TextArea
                    value={env_text}
                    rows={3}
                    placeholder="API_KEY=xxx"
                    onChange={(event) => setEnvText(event.target.value)}
                  />
                </Field>
              </>
            ) : (
              <>
                <Field
                  label="服务器地址"
                  error={field_errors.url}
                  hint="需以 http:// 或 https:// 开头。"
                >
                  <TextInput
                    value={url}
                    placeholder="https://example.com/mcp"
                    onChange={(event) => setUrl(event.target.value)}
                  />
                </Field>
                <Field
                  label="请求头"
                  error={field_errors.headers}
                  hint="一行一个 Name: Value，可留空。"
                >
                  <TextArea
                    value={headers_text}
                    rows={3}
                    placeholder="Authorization: Bearer xxx"
                    onChange={(event) => setHeadersText(event.target.value)}
                  />
                </Field>
              </>
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={on_close}>
            取消
          </Button>
          <Button variant="primary" disabled={is_saving} onClick={() => void handleSave()}>
            {is_saving ? "保存中…" : "保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
