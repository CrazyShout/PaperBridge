# 依赖与来源

| 组件 | 固定版本/提交 | 使用情况 | 许可证 |
| --- | --- | --- | --- |
| Zotero Desktop | [构建矩阵](supported-builds.md) | 实测 10.0.11、11.0、11.0.1，不随插件分发 | AGPL-3.0-or-later |
| Node.js | [24.24.0 LTS](https://nodejs.org/en/blog/release/v24.24.0) | 构建和服务端使用相同安全更新版本 | MIT 等上游声明 |
| TypeScript | 7.0.2 | 仅构建依赖 | Apache-2.0 |
| esbuild | 0.28.2 | 仅构建依赖 | MIT |
| Zotero Plugin Template | 306d4e2a0959a7b2f5e44bb38169fb25f841dbaf | 仅作参考，未引入 toolkit | AGPL-3.0 |
| 坚果云 | [WebDAV](https://help.jianguoyun.com/?p=2064) | 按需调用 HTTPS 接口，无客户端依赖 | 服务方条款 |
| rclone | [v1.76.1](https://downloads.rclone.org/v1.76.1/) | 可选的个人 OneDrive 试用工具，单独下载，逐次核验二进制摘要 | MIT |
| OpenList | [v4.2.9](https://github.com/OpenListTeam/OpenList/releases/tag/v4.2.9) 和 [v4.2.10](https://github.com/OpenListTeam/OpenList/releases/tag/v4.2.10) | 前者完成历史百度实测，本次均使用隔离的 Local 挂载 | AGPL-3.0 |

PaperBridge 使用 Zotero bootstrap 生命周期，npm 的开发依赖由 package-lock.json 锁定。服务端只依赖 Node 内置模块。Python 3.9 或更高版本用于构建、部署辅助与测试，脚本仅使用标准库。Windows 包从官方源下载 Zotero，核对校验和与签名。源码快照不包含第三方客户端、OpenList 二进制、网盘令牌或 npm 依赖目录。

版本变化需重新核对原生行为。参考资料包括以下官方说明和接口定义。

- [Zotero 插件生命周期与 manifest](https://www.zotero.org/support/dev/zotero_7_for_developers)
- [Zotero Plugin Template 固定提交](https://github.com/windingwind/zotero-plugin-template/tree/306d4e2a0959a7b2f5e44bb38169fb25f841dbaf)
- [OpenList 固定标签](https://github.com/OpenListTeam/OpenList/tree/0497ee853853eff5fc0ada9f21684a990887de83)
- [OpenList 百度驱动文档](https://doc.oplist.org/guide/drivers/baidu)
- [Zotero 数据与文件同步](https://www.zotero.org/support/sync)
- [Mozilla PathUtils 接口](https://raw.githubusercontent.com/mozilla/gecko-dev/master/dom/chrome-webidl/PathUtils.webidl)
- [Mozilla IOUtils 接口](https://raw.githubusercontent.com/mozilla/gecko-dev/master/dom/chrome-webidl/IOUtils.webidl)

Mozilla 网页为接口辅助材料，不能替代当前 Zotero 实机验证。后续版本需单独审计。
