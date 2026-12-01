/**
 * 集中路径定义 —— 打包版路径重定向的唯一入口。
 *
 * 开发态（node --import tsx/esm server.ts）：默认写 backend/data 与 backend/skills。
 * 打包版（Tauri sidecar）：设置 NIS_DATA_DIR / NIS_SKILLS_DIR 环境变量指向用户数据目录
 * （如 %APPDATA%/nis/data 与 %APPDATA%/nis/skills），全部落盘位置随之迁移，代码零改动。
 */
import path from 'node:path'

const BACKEND_DIR = path.resolve(import.meta.dirname)
export const BACKEND_ROOT = BACKEND_DIR

/** ★1130：环境变量只认**有实际内容**的值 —— 空串 / 纯空白一律视为"没设"。
 *  踩过的坑：某次启动 NIS_DATA_DIR 被设成单个空格 " "，`cond ? a : b` 判它真值
 *  ⇒ path.resolve(" ") 解析成 `backend\ `（末尾带空格）⇒ 整套数据（sessions/teams/logs，
 *  实测 1068 个文件 / 105MB）全写进那个空格目录，还被打进安装包，
 *  导致 `_verify_setup.mjs` 报「程序清单项无效：pack/backend/ /.rootpath-migrated.json」。 */
function envDir(name: string): string {
  const raw = String(process.env[name] ?? '').trim()
  return raw ? path.resolve(raw) : ''
}

export const DATA_ROOT = envDir('NIS_DATA_DIR') || path.join(BACKEND_DIR, 'data')

export const SKILLS_ROOT = envDir('NIS_SKILLS_DIR') || path.join(BACKEND_DIR, 'skills')

/** 项目根（自我修改用）：backend 的父目录。开发态 = <旧dev仓库>；打包态为资源目录内（只读源码无意义，self-modify 工具集此时退化） */
export const PROJECT_ROOT = path.resolve(BACKEND_DIR, '..')
