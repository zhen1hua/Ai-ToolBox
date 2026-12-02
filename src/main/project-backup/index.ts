/**
 * 项目 git 备份模块（第一批：扫描器 + 排除规则 + 备份执行器）。
 *
 * 第二批会在此之上加：IPC 通道、备份中心 UI、版本时间线与 diff。
 * 第三批加：定时触发、远端推送、AI commit 信息。
 */

export * from './types'
export * from './scanner'
export * from './ignore'
export * from './engine'
export * from './config'
