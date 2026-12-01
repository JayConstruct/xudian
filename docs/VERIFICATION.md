# 当前版本与验收

## 最新公开发布

2026-12-02 发布 Android 测试版 `v0.2.0-beta.38`、任务 1.12.0、想法 1.3.1 和任务规划 1.17.3。三个架构的公开 APK 均已核对源码提交、版本、ABI、固定签名、SHA-256 和内置模块。三个独立模块包均已从公开地址取回，与商店索引及本地发布包一致。[本版说明](releases/v0.2.0-beta.38.md) · [校验报告](verification/release-20261202-beta38.json)

## 最近设备验收

x86_64 模拟器已覆盖更新至 beta.38，三个模块均已启用并核对摘要。实测项目和目录长按菜单的编辑、移动、删除、返回与重开，想法的全部与收藏切换，以及任务规划看板返回后重开。55 项本地 Flutter 回归通过，GitHub 三组完整 Flutter 测试均通过。[Android CI](https://github.com/JayConstruct/xudian/actions/runs/46710019646)

## 复验入口

- [模拟器更新与验收](EMULATOR_UPDATE.md)
- [首次安装复验](INSTALLATION.md#自动复验)
- [冷启动采样](PERFORMANCE.md#进程冷启动采样)
- [平台验收矩阵](PLATFORM_VERIFICATION.md)

设备日志、截图和快照保存在本机 `dist/verification/`，旧版发布记录可从对应 Git 标签查阅。
