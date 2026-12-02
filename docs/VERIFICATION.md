# 当前版本与验收

## 最新公开发布

2026-12-02 发布 Android 测试版 `v0.2.0-beta.39` 和想法 1.3.5。三个架构的公开 APK 均已核对源码提交、版本、ABI、固定签名、SHA-256 和内置模块。想法模块包已从公开地址取回，与商店索引及本地发布包一致。[本版说明](releases/v0.2.0-beta.39.md) · [校验报告](verification/release-20261202-beta39.json)

## 最近设备验收

x86_64 模拟器已覆盖更新至 beta.39 和想法 1.3.5，并核对安装摘要。实测空白输入、连续输入、保存后保留焦点、返回与重开。15 项本地 Flutter 测试和 GitHub 三组完整 Flutter 测试通过。[Android CI](https://github.com/JayConstruct/xudian/actions/runs/46849095830)

## 复验入口

- [模拟器更新与验收](EMULATOR_UPDATE.md)
- [首次安装复验](INSTALLATION.md#自动复验)
- [冷启动采样](PERFORMANCE.md#进程冷启动采样)
- [平台验收矩阵](PLATFORM_VERIFICATION.md)

设备日志、截图和快照保存在本机 `dist/verification/`，旧版发布记录可从对应 Git 标签查阅。
