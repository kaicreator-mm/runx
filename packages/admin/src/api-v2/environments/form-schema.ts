/**
 * SEP04-B (#729) — schema-driven form descriptors for the environment and
 * execution lifecycle. These descriptors are presentation data only: the
 * server re-validates every field against the frozen S0 request contracts
 * before anything is forwarded to the control-plane authority. Destructive
 * lifecycle actions are explicitly flagged so the frontend must render an
 * impact review plus an explicit confirmation before submitting.
 */

export const ENVIRONMENTS_SCHEMA_REVISION = "environments-json-v1";
export const ENVIRONMENT_CREATE_REVISION = "environment-create-json-v1";
export const ENVIRONMENT_EXECUTE_REVISION = "environment-execute-json-v1";
export const ENVIRONMENT_BUILD_REVISION = "environment-build-json-v1";
export const ENVIRONMENT_LIFECYCLE_REVISION = "environment-lifecycle-json-v1";

export interface EnvironmentFormField {
  name: string;
  label: string;
  kind: "text" | "integer" | "textarea" | "select" | "checkbox";
  required?: boolean;
  help?: string;
  options?: readonly { value: string; label: string }[];
}

export interface EnvironmentFormDescriptor {
  revision: string;
  action: string;
  destructive: boolean;
  title: string;
  /** Human-readable impact statement shown in the review step. */
  impact: string;
  fields: readonly EnvironmentFormField[];
}

export const EGRESS_CLASS_OPTIONS = [
  { value: "internal", label: "internal（仅平台与厂商内网）" },
  { value: "registries", label: "registries（附加镜像仓库）" },
  { value: "allowlist", label: "allowlist（声明目的地白名单）" },
  { value: "internet", label: "internet（完全出站）" },
  { value: "none", label: "none（禁止出站）" },
] as const;

export const SIDE_EFFECT_OPTIONS = [
  { value: "none", label: "none（无副作用）" },
  { value: "idempotent", label: "idempotent（幂等副作用）" },
  { value: "external", label: "external（外部副作用）" },
] as const;

export function createEnvironmentForm(): EnvironmentFormDescriptor {
  return {
    revision: ENVIRONMENT_CREATE_REVISION,
    action: "create",
    destructive: false,
    title: "创建环境",
    impact: "将向控制面提交一个新的环境创建操作；创建是异步的，受理不等于 READY。",
    fields: [
      { name: "revision_id", label: "运行时修订 ID（须为 READY 修订）", kind: "text", required: true },
      { name: "cpu", label: "CPU 核数", kind: "integer", required: true },
      { name: "memory_gib", label: "内存（GiB）", kind: "integer", required: true },
      { name: "max_seconds", label: "最长运行秒数", kind: "integer", required: true },
      { name: "egress_class", label: "出站网络类别", kind: "select", required: true, options: EGRESS_CLASS_OPTIONS },
      { name: "provider", label: "云厂商固定（可留空）", kind: "text" },
      { name: "regions", label: "区域（逗号分隔，可留空）", kind: "text" },
    ],
  };
}

export function buildEnvironmentForm(): EnvironmentFormDescriptor {
  return {
    revision: ENVIRONMENT_BUILD_REVISION,
    action: "build",
    destructive: false,
    title: "上传上下文并构建运行时",
    impact: "将先把上下文写入租户隔离的持久对象存储，再提交异步构建；上传或受理均不等于发布成功。",
    fields: [
      { name: "context_b64", label: "构建上下文（标准 padded base64，解码后 ≤64MiB）", kind: "textarea", required: true },
      { name: "dockerfile_path", label: "Dockerfile 相对路径", kind: "text", required: true },
      { name: "source_revision", label: "源修订（可留空）", kind: "text" },
      { name: "platform", label: "目标平台", kind: "text", required: true },
      { name: "target", label: "构建 target（可留空）", kind: "text" },
      { name: "args", label: "公开构建参数（每行 KEY=value，禁止秘密）", kind: "textarea" },
    ],
  };
}

export function executeEnvironmentForm(): EnvironmentFormDescriptor {
  return {
    revision: ENVIRONMENT_EXECUTE_REVISION,
    action: "execute",
    destructive: false,
    title: "在环境中执行命令",
    impact: "将在指定环境的一代内提交一条命令执行；受理只代表排队，结果以轮询的操作状态为准。",
    fields: [
      { name: "expected_generation", label: "期望代（generation 栅栏）", kind: "integer", required: true },
      { name: "expected_state_version", label: "期望状态版本（state_version 栅栏）", kind: "integer", required: true },
      { name: "command", label: "命令（每行一个参数）", kind: "textarea", required: true },
      { name: "timeout_seconds", label: "超时秒数", kind: "integer", required: true },
      { name: "side_effects", label: "副作用级别", kind: "select", required: true, options: SIDE_EFFECT_OPTIONS },
      { name: "workdir", label: "工作目录（可留空）", kind: "text" },
    ],
  };
}

export type LifecycleAction = "save" | "save_then_release" | "resume_current" | "delete";

const LIFECYCLE_IMPACT: Record<LifecycleAction, string> = {
  save: "将保存环境当前状态并产生一个新检查点；保存期间环境不可执行新命令。",
  save_then_release: "将先保存再释放环境的专属资源；释放后环境保留状态但不再持有分配。",
  resume_current: "将从当前检查点恢复环境到一个新的代；恢复前的代将结束。",
  delete: "将删除环境及其运行时记录；删除开始后不可撤销，检查点工件按保留策略清理。",
};

export function lifecycleEnvironmentForm(action: LifecycleAction): EnvironmentFormDescriptor {
  const destructive = action === "save_then_release" || action === "delete";
  const titles: Record<LifecycleAction, string> = {
    save: "保存环境",
    save_then_release: "保存并释放环境",
    resume_current: "恢复环境",
    delete: "删除环境",
  };
  return {
    revision: ENVIRONMENT_LIFECYCLE_REVISION,
    action,
    destructive,
    title: titles[action],
    impact: LIFECYCLE_IMPACT[action],
    fields: [
      { name: "expected_generation", label: "期望代（generation 栅栏）", kind: "integer", required: true },
      { name: "expected_state_version", label: "期望状态版本（state_version 栅栏）", kind: "integer", required: true },
      ...(destructive
        ? [{ name: "confirm", label: "我已阅读影响说明并确认执行", kind: "checkbox" as const, required: true }]
        : []),
    ],
  };
}

export const LIFECYCLE_ACTIONS: readonly LifecycleAction[] = [
  "save",
  "save_then_release",
  "resume_current",
  "delete",
];
