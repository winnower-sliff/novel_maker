// v2 入口：纯 Node 常驻服务 + 系统托盘，无 Electron。
import { dailyBackup } from './backup.js'
import { initConfig } from './config.js'
import { connectHost } from './connect.js'
import { sweepLegacyAliases } from './director/archive.js'
import { recoverJobsOnBoot, watchdogTick } from './jobs.js'
import { stampLogLines } from './logStamp.js'
import { startServer } from './server.js'
import { getServerStatus } from './serverState.js'
import { purgeDraftBooks, sweepStateRelations } from './store.js'
import { shutdown, startTray } from './tray.js'

// 最先装上：之后每一行日志（含启动序列与未捕获异常）都带时间戳
stampLogLines()
process.title = 'novel-maker'

async function main(): Promise<void> {
  initConfig()

  await startServer()
  // 清理误触「开新书」留下的空草稿书（用户从未发言）
  purgeDraftBooks()
  // 存量别称一次性清理：修复前记下的泛指描述（「年轻外乡人」「这女人」）拿去匹配满篇误中
  sweepLegacyAliases()
  // 存量清扫：活状态里混入的 relations 脏键（关系网只住顶层字段）
  sweepStateRelations()
  // 写作任务恢复：重启前 running 的任务标 failed（W13 可 retry 续跑）+ 看门狗巡检
  recoverJobsOnBoot()
  setInterval(watchdogTick, 60_000).unref()
  // 每日备份：错开启动高峰；电脑端常开则每 24h 检查一次（今天备过就跳过）
  setTimeout(() => void dailyBackup(), 15_000).unref()
  setInterval(() => void dailyBackup(), 24 * 60 * 60_000).unref()
  const status = getServerStatus()
  const { host, port } = connectHost()
  console.log(`[novel-maker] 服务已启动：${host}:${port}（版本 ${status.version}）`)

  try {
    await startTray()
  } catch (err) {
    // 托盘失败不致命：服务照常跑，靠日志/手动重启
    console.error('[novel-maker] 托盘启动失败（服务继续运行）：', err)
  }
}

main().catch((err) => {
  console.error('[novel-maker] 启动失败：', err)
  process.exitCode = 1
})

let shuttingDown = false
async function exitGracefully(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[novel-maker] 收到 ${signal}，正在退出…`)
  await shutdown() // stopServer → tray.kill → process.exit(0)
}

process.on('SIGINT', () => void exitGracefully('SIGINT'))
process.on('SIGTERM', () => void exitGracefully('SIGTERM'))

// 常驻服务兜底：未捕获异常只记录不退出（请求路径各自 try/catch），
// 连续崩溃的极端情况由用户经托盘/任务管理器重启。
process.on('uncaughtException', (err) => {
  console.error('[novel-maker] uncaughtException：', err)
})
process.on('unhandledRejection', (err) => {
  console.error('[novel-maker] unhandledRejection：', err)
})
