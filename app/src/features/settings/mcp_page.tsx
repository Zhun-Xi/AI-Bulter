import { useCallback, useEffect, useState } from "react";
import { Info, Loader2, Pencil, Plug, Plus, Trash2 } from "lucide-react";
import type {
  McpKeyValue,
  McpServerInput,
  McpServerTestResult,
  McpServerView,
  McpToolLoading,
  McpTransport,
} from "@/types/domain";
import {
  deleteMcpServer,
  listMcpServers,
  saveMcpServer,
  setMcpServerEnabled,
  testMcpServer,
} from "@/api/mcp_api";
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
import { SettingsDetailLayout } from "./settings_page";

/** 内置服务器的说明；未知内置服务器给一句通用文案。 */
function describeBuiltinServer(server: McpServerView): string {
  const provider = server.transport.kind === "builtin" ? server.transport.provider : "";
  if (provider === "memory") {
    return "本地长期记忆：AI 可检索、新增、更新和删除记忆；默认启用，删除需逐次确认。";
  }
  if (provider === "echo") {
    return "联调用：原样返回文本，默认停用。";
  }
  if (provider === "schedule") {
    return "日程：AI 可检索、新增、更新和删除日程；删除需逐次确认。";
  }
  return "内置工具服务器。";
}

function describeTransport(transport: McpTransport): string {
  if (transport.kind === "stdio") {
    return [transport.command, ...transport.args].join(" ").trim();
  }
  if (transport.kind === "http") {
    return transport.url;
  }
  return "进程内执行，不建立外部连接";
}

/** 自定义服务器排前面，内置的记忆/日程居中，echo 垫底。 */
function sortServers(servers: McpServerView[]): McpServerView[] {
  const rank = (server: McpServerView): number => {
    if (!server.isBuiltin) {
      return 0;
    }
    const provider = server.transport.kind === "builtin" ? server.transport.provider : "";
    return provider === "echo" ? 2 : 1;
  };
  return [...servers].sort(
    (left, right) => rank(left) - rank(right) || left.createdAt - right.createdAt,
  );
}

/** MCP 服务器：列表、启停、测试连接、新增/编辑/删除。 */
export function McpPage() {
  const pushToast = useAppStore((state) => state.pushToast);
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [is_loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [test_results, setTestResults] = useState<Record<string, McpServerTestResult>>({});
  const [testing_id, setTestingId] = useState<string | null>(null);
  const [editing, setEditing] = useState<McpServerView | null>(null);
  const [is_form_open, setFormOpen] = useState(false);
  const [deleting, setDeleting] = useState<McpServerView | null>(null);
  const [is_deleting, setIsDeleting] = useState(false);

  const refresh = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      setServers(sortServers(await listMcpServers()));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "加载 MCP 服务器失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handleToggle(server: McpServerView, enabled: boolean): Promise<void> {
    // 乐观更新，失败回滚。
    setServers((previous) =>
      previous.map((item) => (item.id === server.id ? { ...item, enabled } : item)),
    );
    try {
      await setMcpServerEnabled(server.id, enabled);
      pushToast(`${enabled ? "已启用" : "已停用"}「${server.name}」`);
    } catch (cause) {
      setServers((previous) =>
        previous.map((item) => (item.id === server.id ? { ...item, enabled: !enabled } : item)),
      );
      pushToast(cause instanceof Error ? cause.message : "更新状态失败", "error");
    }
  }

  async function handleTest(server: McpServerView): Promise<void> {
    if (testing_id) {
      return;
    }
    setTestingId(server.id);
    try {
      const result = await testMcpServer(server.id);
      setTestResults((previous) => ({ ...previous, [server.id]: result }));
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "测试连接失败", "error");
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
      await deleteMcpServer(deleting.id);
      pushToast(`已删除 MCP 服务器「${deleting.name}」`);
      setDeleting(null);
      await refresh();
    } catch (cause) {
      pushToast(cause instanceof Error ? cause.message : "删除失败", "error");
    } finally {
      setIsDeleting(false);
    }
  }

  const custom_count = servers.filter((server) => !server.isBuiltin).length;

  return (
    <SettingsDetailLayout
      title="MCP 服务器"
      description="接入外部工具与数据源；内置 Echo 用于联调工具调用与审批链路。"
    >
      <Button
        variant="primary"
        className="self-start"
        onClick={() => {
          setEditing(null);
          setFormOpen(true);
        }}
      >
        <Plus size={15} />
        新增服务器
      </Button>

      {is_loading ? (
        <p className="py-10 text-center text-[13px] text-muted">正在加载 MCP 服务器…</p>
      ) : error ? (
        <div className="flex flex-col items-start gap-2 rounded-card bg-danger-soft px-4 py-3">
          <p className="text-[13px] text-danger">{error}</p>
          <Button size="sm" variant="secondary" onClick={() => void refresh()}>
            重试
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {servers.map((server) => (
            <McpServerCard
              key={server.id}
              server={server}
              test_result={test_results[server.id] ?? null}
              is_testing={testing_id === server.id}
              on_toggle={(enabled) => void handleToggle(server, enabled)}
              on_test={() => void handleTest(server)}
              on_edit={() => {
                setEditing(server);
                setFormOpen(true);
              }}
              on_delete={() => setDeleting(server)}
            />
          ))}
          {custom_count === 0 ? (
            <EmptyState
              icon={<Plug size={22} />}
              title="还没有自定义 MCP 服务器"
              description="添加 stdio 或 HTTP 服务器后，其工具会在下一次发送时提供给模型；内置 Echo 仅供联调。"
            />
          ) : null}
        </div>
      )}

      {is_form_open ? (
        <McpServerDialog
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
        title="删除 MCP 服务器"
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

function McpServerCard({
  server,
  test_result,
  is_testing,
  on_toggle,
  on_test,
  on_edit,
  on_delete,
}: {
  server: McpServerView;
  test_result: McpServerTestResult | null;
  is_testing: boolean;
  on_toggle: (enabled: boolean) => void;
  on_test: () => void;
  on_edit: () => void;
  on_delete: () => void;
}) {
  return (
    <div className="flex flex-col gap-2 rounded-card bg-surface p-4 shadow-card">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-[15px] font-medium text-fg">{server.name}</h3>
        <span className="shrink-0 rounded-pill bg-hover px-2 py-0.5 text-[11px] text-fg-soft">
          {server.transport.kind === "builtin" ? "内置" : server.transport.kind}
        </span>
        <label className="flex shrink-0 items-center gap-1.5 text-[12.5px] text-fg-soft">
          {server.enabled ? "已启用" : "已停用"}
          <Switch
            aria_label={`${server.name} 启用开关`}
            checked={server.enabled}
            onCheckedChange={on_toggle}
          />
        </label>
      </div>

      <p title={describeTransport(server.transport)} className="truncate font-mono text-[12px] text-muted">
        {describeTransport(server.transport)}
      </p>

      {server.isBuiltin ? (
        <p className="flex items-start gap-1.5 text-[12.5px] leading-relaxed text-fg-soft">
          <Info size={13} className="mt-0.5 shrink-0 text-muted" />
          {describeBuiltinServer(server)}
        </p>
      ) : null}

      {test_result ? (
        <div
          className={cn(
            "rounded-control px-2.5 py-2 text-[12.5px]",
            test_result.ok ? "bg-accent-soft text-accent" : "bg-danger-soft text-danger",
          )}
        >
          {test_result.ok ? "连接成功" : "连接失败"} · {test_result.message}
          {test_result.latencyMs > 0 ? ` · ${test_result.latencyMs}ms` : ""}
          {test_result.ok && test_result.tools.length > 0 ? (
            <details className="mt-1">
              <summary className="cursor-pointer text-[12px]">
                共 {test_result.tools.length} 个工具 · 查看工具名
              </summary>
              <ul className="mt-1 flex flex-col gap-0.5 text-[12px]">
                {test_result.tools.map((tool) => (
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
          ) : (
            "测试连接"
          )}
        </Button>
        {server.isBuiltin ? null : (
          <>
            <Button size="sm" variant="ghost" onClick={on_edit}>
              <Pencil size={13} />
              编辑
            </Button>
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

function toKeyValues(text: string, separator: string): { values: McpKeyValue[]; error: string | null } {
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

function McpServerDialog({
  initial,
  on_close,
  on_saved,
}: {
  initial: McpServerView | null;
  on_close: () => void;
  on_saved: (name: string, is_new: boolean) => void;
}) {
  const is_narrow = useIsNarrow();
  const pushToast = useAppStore((state) => state.pushToast);
  const [name, setName] = useState(initial?.name ?? "");
  const [kind, setKind] = useState<"stdio" | "http">(
    initial?.transport.kind === "http" ? "http" : "stdio",
  );
  const [command, setCommand] = useState(
    initial?.transport.kind === "stdio" ? initial.transport.command : "",
  );
  const [args_text, setArgsText] = useState(
    initial?.transport.kind === "stdio" ? initial.transport.args.join("\n") : "",
  );
  const [env_text, setEnvText] = useState(
    initial?.transport.kind === "stdio"
      ? initial.transport.env.map((item) => `${item.name}=${item.value}`).join("\n")
      : "",
  );
  const [url, setUrl] = useState(initial?.transport.kind === "http" ? initial.transport.url : "");
  const [headers_text, setHeadersText] = useState(
    initial?.transport.kind === "http"
      ? initial.transport.headers.map((item) => `${item.name}: ${item.value}`).join("\n")
      : "",
  );
  const [cwd, setCwd] = useState(
    initial?.transport.kind === "stdio" ? (initial.transport.cwd ?? "") : "",
  );
  const [server_name, setServerName] = useState(initial?.serverName ?? "");
  const [tool_loading, setToolLoading] = useState<McpToolLoading>(
    initial?.toolLoading ?? "eager",
  );
  const [tool_timeout, setToolTimeout] = useState(
    initial?.toolTimeoutMs ? String(Math.round(initial.toolTimeoutMs / 1000)) : "",
  );
  const [startup_timeout, setStartupTimeout] = useState(
    initial?.startupTimeoutMs ? String(Math.round(initial.startupTimeoutMs / 1000)) : "",
  );
  const [field_errors, setFieldErrors] = useState<Record<string, string>>({});
  const [is_saving, setSaving] = useState(false);

  async function handleSave(): Promise<void> {
    const errors: Record<string, string> = {};
    if (!name.trim()) {
      errors.name = "请填写服务器名称";
    }
    // 短名就是模型看到的工具名前缀，外部服务器必填。
    const trimmed_server_name = server_name.trim();
    if (!trimmed_server_name) {
      errors.serverName = "请填写短名（工具名前缀）";
    } else if (!/^[A-Za-z0-9_-]{1,32}$/.test(trimmed_server_name)) {
      errors.serverName = "只能是 1-32 位字母、数字、下划线或连字符";
    }
    const tool_timeout_seconds = tool_timeout.trim() === "" ? null : Number(tool_timeout);
    if (tool_timeout_seconds !== null && (!Number.isFinite(tool_timeout_seconds) || tool_timeout_seconds <= 0)) {
      errors.toolTimeout = "必须是正整数秒";
    }
    const startup_timeout_seconds =
      startup_timeout.trim() === "" ? null : Number(startup_timeout);
    if (
      startup_timeout_seconds !== null &&
      (!Number.isFinite(startup_timeout_seconds) || startup_timeout_seconds <= 0)
    ) {
      errors.startupTimeout = "必须是正整数秒";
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
        cwd: cwd.trim() === "" ? null : cwd.trim(),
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
    const input: McpServerInput = {
      id: initial?.id,
      name: name.trim(),
      transport,
      enabled: initial?.enabled ?? true,
      serverName: trimmed_server_name,
      toolLoading: tool_loading,
      toolTimeoutMs:
        tool_timeout_seconds === null ? null : Math.round(tool_timeout_seconds * 1000),
      startupTimeoutMs:
        startup_timeout_seconds === null ? null : Math.round(startup_timeout_seconds * 1000),
    };
    try {
      await saveMcpServer(input);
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
          title={initial ? "编辑 MCP 服务器" : "新增 MCP 服务器"}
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
              label="短名"
              error={field_errors.serverName}
              hint="模型的工具名前缀：mcp__<短名>__<工具名>。1-32 位字母/数字/下划线/连字符。"
            >
              <TextInput
                value={server_name}
                placeholder="例如 github"
                onChange={(event) => setServerName(event.target.value)}
              />
            </Field>

            <Field label="传输类型">
              <div role="radiogroup" aria-label="传输类型" className="flex gap-2">
                {(["stdio", "http"] as const).map((option) => (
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
                <Field label="环境变量" error={field_errors.env} hint="一行一个 KEY=VALUE，可留空。">
                  <TextArea
                    value={env_text}
                    rows={3}
                    placeholder="API_KEY=xxx"
                    onChange={(event) => setEnvText(event.target.value)}
                  />
                </Field>
                <Field
                  label="工作目录"
                  hint="子进程的当前目录，可留空（继承宿主进程）。"
                >
                  <TextInput
                    value={cwd}
                    placeholder="例如 D:/work/mcp"
                    onChange={(event) => setCwd(event.target.value)}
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
                <Field label="请求头" error={field_errors.headers} hint="一行一个 Name: Value，可留空。">
                  <TextArea
                    value={headers_text}
                    rows={3}
                    placeholder="Authorization: Bearer xxx"
                    onChange={(event) => setHeadersText(event.target.value)}
                  />
                </Field>
              </>
            )}

            <Field label="工具加载" hint="按需加载只登记名字，模型先经 tool_search 取参数定义再调用。">
              <div role="radiogroup" aria-label="工具加载" className="flex gap-2">
                {(
                  [
                    ["eager", "直接加载"],
                    ["on-demand", "按需加载"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={tool_loading === value}
                    onClick={() => setToolLoading(value)}
                    className={cn(
                      "min-h-11 flex-1 rounded-control px-3 py-2 text-[14px] transition-colors",
                      tool_loading === value
                        ? "bg-accent text-accent-fg"
                        : "bg-hover text-fg-soft hover:text-fg",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </Field>

            <Field
              label="工具调用超时（秒）"
              error={field_errors.toolTimeout}
              hint="可留空，默认 60 秒。"
            >
              <TextInput
                value={tool_timeout}
                inputMode="numeric"
                placeholder="60"
                onChange={(event) => setToolTimeout(event.target.value)}
              />
            </Field>

            <Field
              label="启动超时（秒）"
              error={field_errors.startupTimeout}
              hint="可留空，默认 15 秒。npx 首次下载依赖较慢时可放宽。"
            >
              <TextInput
                value={startup_timeout}
                inputMode="numeric"
                placeholder="15"
                onChange={(event) => setStartupTimeout(event.target.value)}
              />
            </Field>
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
