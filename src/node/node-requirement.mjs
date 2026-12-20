import semver from 'semver'

// DSH 在 package.json 的 engines.node 里声明运行要求；桌面端按目标版本动态读取它。
// 这里的范围只是「拿不到 DSH 清单」时的宽松兜底（历史上 DSH 支持过的下限），
// 不决定实际安装/更新时的兼容性判断。
export const FALLBACK_NODE_RANGE = '^22.19.0 || >=24.0.0'

// 兼容旧导出名：现有调用方与文档仍按 REQUIRED_NODE_RANGE 引用兜底范围。
export const REQUIRED_NODE_RANGE = FALLBACK_NODE_RANGE

// 外部清单里的 engines.node 是 semver range 文本，必须先校验再用于比较，
// 防止被篡改的软件源借一个畸形范围让所有版本都"兼容"。
export function normalizeNodeRange(raw) {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  const valid = semver.validRange(text)
  return valid ? text : null
}

// 取第一个可用的范围：目标 DSH 的 engines → 已安装 DSH 的 engines → 兜底。
export function resolveNodeRequirement(...ranges) {
  for (const raw of ranges) {
    const normalized = normalizeNodeRange(raw)
    if (normalized) return normalized
  }
  return FALLBACK_NODE_RANGE
}
