import { isDshUpdateRequired } from '../dsh-runtime.mjs'
import { resolveNodeRequirement } from '../node/node-requirement.mjs'
import { describeError } from '../redaction.mjs'
import { nodeEnvironmentForRequirement } from './node-environment.mjs'
import {
  dshUpdateLaunchNotice,
  isDshUpdateNotified,
  readDshUpdateNotice,
  writeDshUpdateNotice,
} from './dsh-update.mjs'

// 提示里要说清"装到哪儿"：系统 Node.js 进用户全局环境，私有 runtime 进应用目录。
function scopeLabel(nodeEnvironment) {
  return nodeEnvironment.source === 'system' ? '用户全局环境' : '应用私有环境'
}

// 启动前的版本决策：首次安装静默完成（没有旧版本可退），已有版本时**每个版本只
// 询问一次**（选择"稍后"就用当前版本启动，托盘仍可随时更新）。
//
// store 是控制器的共享状态：{ getState, setState, markFailed }。
export function createLaunchPreparer({
  resolver,
  runner,
  reportStatus,
  showMessageBox,
  noticePath,
  store,
  resolveNodeForRange,
}) {
  async function askToUpdate({ message, detail }) {
    const { response } = await showMessageBox({
      type: 'info',
      title: '发现 Harness 新版本',
      message,
      detail,
      buttons: ['立即更新', '稍后'],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    })
    return response === 0
  }

  function ensureNode({ nodeEnvironment, env, requiredRange, errorPrefix }) {
    return nodeEnvironmentForRequirement({
      nodeEnvironment,
      env,
      requiredRange,
      resolveNodeForRange,
      reportStatus,
    }).catch((error) => {
      throw new Error(`${errorPrefix}：${describeError(error)}`)
    })
  }

  async function installFirst({ nodeEnvironment, env, latestVersion, nodeRange, registry }) {
    const targetRange = resolveNodeRequirement(nodeRange)
    const active = await ensureNode({
      nodeEnvironment,
      env,
      requiredRange: targetRange,
      errorPrefix: '无法准备安装 DeepSeek Harness 所需的 Node.js',
    })
    try {
      const installation = await runner.install({
        nodeEnvironment: active.nodeEnvironment,
        env: active.env,
        version: latestVersion ?? 'latest',
        registry,
        isUpdate: false,
        requiredRange: targetRange,
      })
      return { installation, nodeEnvironment: active.nodeEnvironment }
    } catch (error) {
      throw new Error(
        `无法在${scopeLabel(active.nodeEnvironment)}安装 DeepSeek Harness：${describeError(error)}`,
      )
    }
  }

  async function installUpdate({
    nodeEnvironment,
    env,
    latestVersion,
    nodeRange,
    installedRange,
    registry,
    onSuccess,
  }) {
    const targetRange = resolveNodeRequirement(nodeRange, installedRange)
    const active = await ensureNode({
      nodeEnvironment,
      env,
      requiredRange: targetRange,
      errorPrefix: '无法准备更新 DeepSeek Harness 所需的 Node.js',
    })
    const installation = await runner.install({
      nodeEnvironment: active.nodeEnvironment,
      env: active.env,
      version: latestVersion,
      registry,
      isUpdate: true,
      requiredRange: targetRange,
    })
    await onSuccess(installation)
    return { installation, nodeEnvironment: active.nodeEnvironment }
  }

  async function prepare({ nodeEnvironment, installed, env }) {
    store.setState({ installedVersion: installed?.version ?? null, error: null })
    const { version: latestVersion, registry, nodeRange, stale } = await resolver.resolve({
      installedVersion: installed?.version ?? null,
    })
    store.setState({
      latestVersion: latestVersion ?? null,
      registry,
      stale,
      nodeRange: nodeRange ?? null,
    })

    if (!installed) {
      // 首次安装没有旧版本可退，失败必须让启动流程报出可执行的错（含装到哪个环境）。
      const result = await installFirst({
        nodeEnvironment,
        env,
        latestVersion,
        nodeRange,
        registry,
      })
      store.setState({ status: 'current', installedVersion: result.installation.version })
      return { installation: result.installation, notice: '', nodeEnvironment: result.nodeEnvironment }
    }

    // 先确保能运行已安装版本（用户可能选择稍后更新）。
    const installedRange = resolveNodeRequirement(installed.nodeRange)
    const running = await ensureNode({
      nodeEnvironment,
      env,
      requiredRange: installedRange,
      errorPrefix: `当前 Node.js ${nodeEnvironment.version} 不满足 DeepSeek Harness v${installed.version} 要求的 ${installedRange}`,
    })
    const label = scopeLabel(running.nodeEnvironment)
    if (!isDshUpdateRequired(installed.version, latestVersion)) {
      reportStatus({
        message: 'DeepSeek Harness 已就绪',
        // 没联网查到版本时不能说"已是最新版本"，那会让人以为网络检查通过了。
        detail: `${stale || !latestVersion ? '使用已安装版本' : '已是最新版本'} ${installed.version} · ${label}`,
      })
      store.setState({ status: 'current' })
      return { installation: installed, notice: '', nodeEnvironment: running.nodeEnvironment }
    }

    store.setState({ status: 'available' })
    const notice = await readDshUpdateNotice(noticePath)
    const skipped = {
      installation: installed,
      notice: dshUpdateLaunchNotice(store.getState()),
      nodeEnvironment: running.nodeEnvironment,
    }
    if (isDshUpdateNotified(notice, latestVersion)) return skipped
    await writeDshUpdateNotice(noticePath, latestVersion)

    const confirmed = await askToUpdate({
      message: `DeepSeek Harness v${latestVersion} 已发布，当前安装的是 v${installed.version}。`,
      detail:
        '选择「立即更新」会在本次启动前完成更新；选择「稍后」将先用当前版本启动，之后可从系统托盘随时更新。',
    })
    if (!confirmed) return skipped

    try {
      const result = await installUpdate({
        nodeEnvironment,
        env,
        latestVersion,
        nodeRange,
        installedRange,
        registry,
        onSuccess: async (installation) => {
          await runner.clearNotice()
          store.setState({ status: 'current', installedVersion: installation.version, error: null })
        },
      })
      return { installation: result.installation, notice: '', nodeEnvironment: result.nodeEnvironment }
    } catch (error) {
      console.warn('[dsh] update failed, using installed version', describeError(error))
      store.markFailed(error, 'update')
      reportStatus({
        message: 'Harness 更新失败',
        detail: `继续使用已安装版本 ${installed.version} · ${label}`,
      })
      return skipped
    }
  }

  return { prepare }
}
