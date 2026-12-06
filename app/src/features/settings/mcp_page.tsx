import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Info, Pencil, Plus, Trash2 } from "lucide-react";
import type {
  McpKeyValue,
  McpServerInput,
  McpServerTestResult,
  McpServerView,
  McpTransport,
} from "@/types/domain";
import {
  deleteMcpServer,
  listMcpServers,
  saveMcpServer,
  setMcpServerEnabled,
  testMcpServer,
} from "@/api/mcp_api";
import { readErrorMessage, useAppStore } from "@/stores/app_store";
import { SectionHeader } from "@/shared/ui/section_header";
import { useIsNarrow } from "@/shared/lib/use_breakpoint";
import { EmptyState } from "@/shared/ui/empty_state";
import { Button } from "@/shared/ui/button";
import { TextInput } from "@/shared/ui/text_input";
import { TextArea } from "@/shared/ui/text_area";
import { Switch } from "@/shared/ui/switch";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "@/shared/ui/dialog";

const TRANSPORT_LABEL: Record<McpTransport["kind"], string> = {
  stdio: "stdio",
  http: "http",
  builtin: "内置",
};

type McpServerField = "name" | "command" | "args" | "env" | "url" | "headers";

type McpServerFieldErrors = Partial<Record<McpServerField, string>>;

interface McpServerFormState {
  name: string;
  kind: "stdio" | "http";
  command: string;
  args_text: string;
  env_text: string;
  url: string;
  headers_text: string;
}

function splitNonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function parseKeyValueText(
  text: string,
  separator: "=" | ":",
  label: string,
  example: string,
): { entries: McpKeyValue[]; error: string | null } {
  const entries: McpKeyValue[] = [];
  const lines = splitNonEmptyLines(text);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const position = line.indexOf(separator);
    const name = position > 0 ? line.slice(0, position).trim() : "";
    if (!name) {
      return {
        entries: [],
        error: `${label}第 ${index + 1} 行格式不正确，应为 ${example}`,
      };
    }
    entries.push({ name, value: line.slice(position + 1).trim() });
  }
  return { entries, error: null };
}

function createFormState(server: McpServerView | null): McpServerFormState {
  if (!server || server.transport.kind === "builtin") {
    return {
      name: server?.name ?? "",
      kind: "stdio",
      command: "",
      args_text: "",
      env_text: "",
      url: "",
      headers_text: "",
    };
  }
  if (server.transport.kind === "stdio") {
    return {
      name: server.name,
      kind: "stdio",
      command: server.transport.command,
      args_text: server.transport.args.join("\n"),
      env_text: server.transport.env
        .map((entry) => `${entry.name}=${entry.value}`)
        .join("\n"),
      url: "",
      headers_text: "",
    };
  }
  return {
    name: server.name,
    kind: "http",
    command: "",
    args_text: "",
    env_text: "",
    url: server.transport.url,
    headers_text: server.transport.headers
      .map((entry) => `${entry.name}: ${entry.value}`)
      .join("\n"),
  };
}

function buildFormInput(
  form: McpServerFormState,
  server: McpServerView | null,
): { errors: McpServerFieldErrors; input: McpServerInput | null } {
  const errors: McpServerFieldErrors = {};
  const name = form.name.trim();
  if (!name) {
    errors.name = "请填写服务器名称";
  }

  let transport: McpTransport;
  if (form.kind === "stdio") {
    const command = form.command.trim();
    if (!command) {
      errors.command = "请填写启动命令";
    }
    const env_result = parseKeyValueText(form.env_text, "=", "环境变量", "KEY=VALUE");
    if (env_result.error) {
      errors.env = env_result.error;
    }
    transport = {
      kind: "stdio",
      command,
      args: splitNonEmptyLines(form.args_text),
      env: env_result.entries,
    };
  } else {
    const url = form.url.trim();
    if (!url) {
      errors.url = "请填写服务器地址";
    } else if (!/^https?:\/\//i.test(url)) {
      errors.url = "地址需以 http:// 或 https:// 开头";
    }
    const headers_result = parseKeyValueText(
      form.headers_text,
      ":",
      "请求头",
      "Name: Value",
    );
    if (headers_result.error) {
      errors.headers = headers_result.error;
    }
    transport = { kind: "http", url, headers: headers_result.entries };
  }

  if (Object.keys(errors).length > 0) {
    return { errors, input: null };
  }

  return {
    errors,
    input: {
      id: server?.id ?? null,
      name,
      transport,
      enabled: server?.enabled ?? false,
    },
  };
}

function describeTransport(transport: McpTransport): string {
  if (transport.kind === "stdio") {
    return [transport.command, ...transport.args].filter(Boolean).join(" ");
  }
  if (transport.kind === "http") {
    return transport.url;
  }
  return "进程内执行，不建立外部连接";
}

/** 内置服务器的能力说明；按 id / provider 区分，便于后续扩展。 */
function describeBuiltinServer(server: McpServerView): string {
  const provider = server.transport.kind === "builtin" ? server.transport.provider : null;
  if (server.id === "builtin-memory" || provider === "memory") {
    return "本地长期记忆：AI 可检索、新增、更新和删除记忆；默认启用，删除需逐次确认。";
  }
  if (server.id === "builtin-echo" || provider === "echo") {
    return "联调用：原样返回文本，默认停用。";
  }
  return "内置工具服务器。";
}

function sortServers(servers: McpServerView[]): McpServerView[] {
  // 自定义服务器优先展示（用户真正要管理的东西）；
  // 内置条目里 Echo 是联调设施，排到最后；记忆库与日程在中间。
  const builtin_rank = (server: McpServerView): number => {
    if (!server.isBuiltin) {
      return 0;
    }
    if (server.id === "builtin-echo") {
      return 2;
    }
    return 1;
  };
  return [...servers].sort((left, right) => {
    const rank_delta = builtin_rank(left) - builtin_rank(right);
    if (rank_delta !== 0) {
      return rank_delta;
    }
    return left.createdAt - right.createdAt;
  });
}

export function McpPage() {
  const pushToast = useAppStore((state) => state.pushToast);

  const [servers, setServers] = useState<McpServerView[]>([]);
  const [is_loading, setLoading] = useState(true);
  const [last_error, setLastError] = useState<string | null>(null);
  const [is_form_open, setFormOpen] = useState(false);
  const [editing_server, setEditingServer] = useState<McpServerView | null>(null);
  const [deleting_server, setDeletingServer] = useState<McpServerView | null>(null);
  const [is_deleting, setDeleting] = useState(false);
  const [toggling_ids, setTogglingIds] = useState<string[]>([]);
  const [testing_ids, setTestingIds] = useState<string[]>([]);
  const [test_results, setTestResults] = useState<Record<string, McpServerTestResult>>({});

  async function refresh(): Promise<void> {
    setLoading(true);
    try {
      const list = await listMcpServers();
      setServers(list);
      setLastError(null);
    } catch (error) {
      setLastError(readErrorMessage(error, "加载 MCP 服务器失败"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  const sorted_servers = sortServers(servers);
  const custom_server_count = servers.filter((server) => !server.isBuiltin).length;

  function openCreateForm(): void {
    setEditingServer(null);
    setFormOpen(true);
  }

  function openEditForm(server: McpServerView): void {
    if (server.isBuiltin) {
      return;
    }
    setEditingServer(server);
    setFormOpen(true);
  }

  async function handleSubmit(input: McpServerInput): Promise<string | null> {
    try {
      const saved = await saveMcpServer(input);
      setServers((previous) => {
        const exists = previous.some((server) => server.id === saved.id);
        return exists
          ? previous.map((server) => (server.id === saved.id ? saved : server))
          : [...previous, saved];
      });
      pushToast(`已保存 MCP 服务器「${saved.name}」`);
      return null;
    } catch (error) {
      return readErrorMessage(error, "保存 MCP 服务器失败");
    }
  }

  async function handleToggle(server: McpServerView, enabled: boolean): Promise<void> {
    if (toggling_ids.includes(server.id)) {
      return;
    }
    setTogglingIds((previous) => [...previous, server.id]);
    setServers((previous) =>
      previous.map((item) => (item.id === server.id ? { ...item, enabled } : item)),
    );
    try {
      const updated = await setMcpServerEnabled(server.id, enabled);
      setServers((previous) =>
        previous.map((item) => (item.id === updated.id ? updated : item)),
      );
      pushToast(`已${updated.enabled ? "启用" : "停用"}「${updated.name}」`);
    } catch (error) {
      // 后端未确认前不假定成功：回滚到切换前的状态。
      setServers((previous) =>
        previous.map((item) =>
          item.id === server.id ? { ...item, enabled: server.enabled } : item,
        ),
      );
      pushToast(readErrorMessage(error, "切换启用状态失败"), "error");
    } finally {
      setTogglingIds((previous) => previous.filter((id) => id !== server.id));
    }
  }

  async function handleTest(server: McpServerView): Promise<void> {
    if (testing_ids.includes(server.id)) {
      return;
    }
    setTestingIds((previous) => [...previous, server.id]);
    try {
      const result = await testMcpServer(server.id);
      setTestResults((previous) => ({ ...previous, [server.id]: result }));
    } catch (error) {
      setTestResults((previous) => ({
        ...previous,
        [server.id]: {
          ok: false,
          message: readErrorMessage(error, "测试连接失败"),
          latencyMs: 0,
          tools: [],
        },
      }));
    } finally {
      setTestingIds((previous) => previous.filter((id) => id !== server.id));
    }
  }

  async function handleDelete(): Promise<void> {
    if (!deleting_server) {
      return;
    }
    const target = deleting_server;
    setDeleting(true);
    try {
      await deleteMcpServer(target.id);
      setServers((previous) => previous.filter((server) => server.id !== target.id));
      setTestResults((previous) => {
        const next = { ...previous };
        delete next[target.id];
        return next;
      });
      pushToast(`已删除 MCP 服务器「${target.name}」`);
    } catch (error) {
      pushToast(readErrorMessage(error, "删除 MCP 服务器失败"), "error");
    } finally {
      setDeleting(false);
      setDeletingServer(null);
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-[880px] flex-col gap-4">
      <SectionHeader
        title="MCP"
        description="接入外部工具与数据源；内置 Echo 用于联调工具调用与审批链路。"
        action={
          <Button
            variant="secondary"
            size="sm"
            className="min-h-11"
            onClick={openCreateForm}
          >
            <Plus size={15} />
            新增服务器
          </Button>
        }
      />

      {is_loading ? (
        <div className="rounded-panel border border-line bg-bg p-5 shadow-card md:p-6">
          <p className="text-[13px] text-muted">正在加载 MCP 服务器…</p>
        </div>
      ) : null}

      {!is_loading && last_error ? (
        <div className="flex flex-col items-start gap-3 rounded-panel border border-line bg-bg p-5 shadow-card md:p-6">
          <p className="text-[13px] text-danger">{last_error}</p>
          <Button className="min-h-11" size="sm" onClick={() => void refresh()}>
            重试
          </Button>
        </div>
      ) : null}

      <div className="flex flex-col gap-3">
        {sorted_servers.map((server) => {
          const test_result = test_results[server.id];
          const is_testing = testing_ids.includes(server.id);
          const is_toggling = toggling_ids.includes(server.id);
          const switch_id = `mcp-enabled-${server.id}`;
          return (
            <article
              key={server.id}
              className="rounded-panel border border-line bg-bg p-4 shadow-card"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <h3 className="truncate text-[14px] font-medium text-fg">
                      {server.name}
                    </h3>
                    {/* 传输类型徽标：内置服务器的 kind 本身就是「内置」，
                        不再额外渲染一个同文案的徽标，避免出现两个「内置」。 */}
                    <span className="shrink-0 rounded-full bg-canvas px-2 text-[10.5px] leading-5 text-muted">
                      {TRANSPORT_LABEL[server.transport.kind]}
                    </span>
                  </div>
                  <p
                    className="mt-0.5 truncate font-mono text-[12px] text-muted"
                    title={describeTransport(server.transport)}
                  >
                    {describeTransport(server.transport)}
                  </p>
                  {server.isBuiltin ? (
                    <p className="mt-1.5 flex items-start gap-1.5 text-[12px] text-muted">
                      <Info size={13} className="mt-0.5 shrink-0" />
                      {describeBuiltinServer(server)}
                    </p>
                  ) : null}
                </div>

                <label
                  htmlFor={switch_id}
                  className="flex min-h-11 shrink-0 cursor-pointer items-center gap-2"
                >
                  <span className="text-[12px] text-muted">
                    {server.enabled ? "已启用" : "已停用"}
                  </span>
                  <Switch
                    id={switch_id}
                    checked={server.enabled}
                    disabled={is_toggling}
                    aria-label={`${server.name} 启用开关`}
                    onCheckedChange={(checked) => void handleToggle(server, checked)}
                  />
                </label>
              </div>

              <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-line/70 pt-3">
                <Button
                  size="sm"
                  variant="secondary"
                  className="min-h-11"
                  disabled={is_testing}
                  onClick={() => void handleTest(server)}
                >
                  {is_testing ? "测试中…" : "测试连接"}
                </Button>
                {!server.isBuiltin ? (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="min-h-11"
                      onClick={() => openEditForm(server)}
                    >
                      <Pencil size={14} />
                      编辑
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="min-h-11 text-danger hover:bg-danger/5"
                      onClick={() => setDeletingServer(server)}
                    >
                      <Trash2 size={14} />
                      删除
                    </Button>
                  </>
                ) : null}
              </div>

              {test_result ? (
                <div className="mt-2 rounded-card border border-line bg-canvas/50 p-2.5 text-[12px]">
                  <p className={test_result.ok ? "text-accent" : "text-danger"}>
                    {test_result.ok ? "连接成功" : "连接失败"} ·{" "}
                    {test_result.message}
                    {test_result.latencyMs > 0 ? ` · ${test_result.latencyMs}ms` : ""}
                  </p>
                  {test_result.tools.length > 0 ? (
                    // 默认只列工具名：description 里是发给模型的提示词原文，
                    // 整段铺在设置页既冗长又暴露内部指令，改为按需展开。
                    <details className="mt-1.5">
                      <summary className="cursor-pointer text-[11.5px] text-muted hover:text-fg">
                        共 {test_result.tools.length} 个工具 · 查看工具名
                      </summary>
                      <ul className="mt-1.5 flex flex-col gap-1">
                        {test_result.tools.map((tool) => (
                          <li key={tool.name} className="flex flex-col gap-0.5">
                            <code className="font-mono text-[11.5px] text-fg">
                              {tool.name}
                            </code>
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </div>
              ) : null}
            </article>
          );
        })}
      </div>

      {!is_loading && !last_error && custom_server_count === 0 ? (
        <div className="rounded-panel border border-line bg-bg shadow-card">
          <EmptyState
            title="还没有自定义 MCP 服务器"
            description="添加 stdio 或 HTTP 服务器后，其工具会在下一次发送时提供给模型；内置 Echo 仅供联调。"
            action={
              <Button variant="secondary" className="min-h-11" onClick={openCreateForm}>
                <Plus size={15} />
                新增服务器
              </Button>
            }
          />
        </div>
      ) : null}

      <McpServerDialog
        open={is_form_open}
        server={editing_server}
        onClose={() => setFormOpen(false)}
        onSubmit={handleSubmit}
      />

      <Dialog
        open={deleting_server !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeletingServer(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader
            title="删除 MCP 服务器"
            description={
              deleting_server
                ? `「${deleting_server.name}」的配置会被删除，后续发送不再加载它的工具。`
                : ""
            }
          />
          <DialogFooter>
            <Button
              variant="secondary"
              className="min-h-11"
              onClick={() => setDeletingServer(null)}
            >
              取消
            </Button>
            <Button
              variant="danger"
              className="min-h-11"
              disabled={is_deleting}
              onClick={() => void handleDelete()}
            >
              {is_deleting ? "删除中…" : "删除"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

interface McpServerDialogProps {
  open: boolean;
  server: McpServerView | null;
  onClose: () => void;
  onSubmit: (input: McpServerInput) => Promise<string | null>;
}

function McpServerDialog({ open, server, onClose, onSubmit }: McpServerDialogProps) {
  const is_narrow = useIsNarrow();
  const [form, setForm] = useState<McpServerFormState>(() => createFormState(server));
  const [errors, setErrors] = useState<McpServerFieldErrors>({});
  const [submit_error, setSubmitError] = useState<string | null>(null);
  const [is_submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setForm(createFormState(server));
      setErrors({});
      setSubmitError(null);
      setSubmitting(false);
    }
  }, [open, server]);

  function updateField<Key extends keyof McpServerFormState>(
    key: Key,
    value: McpServerFormState[Key],
  ): void {
    setForm((previous) => ({ ...previous, [key]: value }));
    if (key !== "kind") {
      setErrors((previous) => {
        const next_errors = { ...previous };
        delete next_errors[key as McpServerField];
        return next_errors;
      });
    }
  }

  async function handleSave(): Promise<void> {
    const { errors: next_errors, input } = buildFormInput(form, server);
    setErrors(next_errors);
    setSubmitError(null);
    if (!input) {
      return;
    }
    setSubmitting(true);
    const error_message = await onSubmit(input);
    setSubmitting(false);
    if (error_message) {
      setSubmitError(error_message);
      return;
    }
    onClose();
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next_open) => {
        if (!next_open) {
          onClose();
        }
      }}
    >
      <DialogContent size="lg">
        <DialogHeader
          title={server ? "编辑 MCP 服务器" : "新增 MCP 服务器"}
          description="保存前仅做格式校验，最终以服务端校验结果为准。"
        />
        <DialogBody>
          <FormField label="名称" error={errors.name}>
            <TextInput
              value={form.name}
              autoFocus={!is_narrow}
              placeholder="例如：本地文件工具"
              onChange={(event) => updateField("name", event.target.value)}
            />
          </FormField>

          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-fg">传输类型</span>
            <div role="radiogroup" aria-label="传输类型" className="flex gap-2">
              <Button
                role="radio"
                aria-checked={form.kind === "stdio"}
                variant={form.kind === "stdio" ? "primary" : "secondary"}
                className="min-h-11 flex-1"
                onClick={() => updateField("kind", "stdio")}
              >
                stdio
              </Button>
              <Button
                role="radio"
                aria-checked={form.kind === "http"}
                variant={form.kind === "http" ? "primary" : "secondary"}
                className="min-h-11 flex-1"
                onClick={() => updateField("kind", "http")}
              >
                http
              </Button>
            </div>
          </div>

          {form.kind === "stdio" ? (
            <>
              <FormField
                label="启动命令"
                hint="例如 npx、node、python，需在系统 PATH 中可执行。"
                error={errors.command}
              >
                <TextInput
                  value={form.command}
                  placeholder="npx"
                  onChange={(event) => updateField("command", event.target.value)}
                />
              </FormField>
              <FormField label="参数" hint="一行一个参数，可留空。" error={errors.args}>
                <TextArea
                  value={form.args_text}
                  placeholder={"-y\n@modelcontextprotocol/server-echo"}
                  onChange={(event) => updateField("args_text", event.target.value)}
                />
              </FormField>
              <FormField
                label="环境变量"
                hint="一行一个 KEY=VALUE，可留空。"
                error={errors.env}
              >
                <TextArea
                  value={form.env_text}
                  placeholder={"API_KEY=xxx"}
                  onChange={(event) => updateField("env_text", event.target.value)}
                />
              </FormField>
            </>
          ) : (
            <>
              <FormField
                label="服务器地址"
                hint="需以 http:// 或 https:// 开头。"
                error={errors.url}
              >
                <TextInput
                  value={form.url}
                  placeholder="https://example.com/mcp"
                  onChange={(event) => updateField("url", event.target.value)}
                />
              </FormField>
              <FormField
                label="请求头"
                hint="一行一个 Name: Value，可留空。"
                error={errors.headers}
              >
                <TextArea
                  value={form.headers_text}
                  placeholder={"Authorization: Bearer xxx"}
                  onChange={(event) => updateField("headers_text", event.target.value)}
                />
              </FormField>
            </>
          )}

          {submit_error ? (
            <p className="text-[12px] text-danger">{submit_error}</p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" className="min-h-11" onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            className="min-h-11"
            disabled={is_submitting}
            onClick={() => void handleSave()}
          >
            {is_submitting ? "保存中…" : "保存"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function FormField({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[13px] font-medium text-fg">{label}</span>
      {children}
      {hint ? <span className="text-[12px] text-muted">{hint}</span> : null}
      {error ? <span className="text-[12px] text-danger">{error}</span> : null}
    </div>
  );
}
