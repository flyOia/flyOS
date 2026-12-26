# SoundSwitch · soundswitch

- 插件目录为 packages/soundswitch/，主要入口有 services/audio.cjs、services/mixer/、ui/audio.tsx。
- **最近变更**　保留独立音频控制源码。本次加入统一插件设置与开发诊断。
- **验证**　类型和清单检查通过，未连接真实音频设备。
- **待验证和下一步**　原生混音器需自行编译。接入前先检查第三方许可和硬件兼容性。
