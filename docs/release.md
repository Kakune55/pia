# 发布 pia

目标仓库 `kakune55/pia`，仅发布稳定版 `vX.Y.Z`。版本号以 `package.json` 为准。`v0.1.0` 为未发布的旧草稿，保留原标签。

1. 更新版本、文档及兼容性说明，提交后确认工作区干净。执行 `bun run check`、`bun test`、`bun run release v0.1.1`。打包只读取 HEAD 中明确列出的文件，不包含依赖、用户数据或 Git 历史。
2. 将 main 和对应标签推到 GitHub：`git tag -a v0.1.1 -m 'pia v0.1.1'`，`git push origin main`，`git push origin v0.1.1`。不要覆盖已发布标签。
3. Actions 运行检查与测试，标签和包版本一致时创建 Release 草稿。检查 `install.sh`、`VERSION`、`pia.tar.gz`、`SHA256SUMS`，补充面向用户的变更说明、升级步骤及数据迁移风险。核对无误后手动发布并设为 Latest。
4. 在干净 Debian 上验证 README 命令、`pia --version` 和 `pia update --check`。已有上一版本时，验证升级、重启和回退。首个正式版公开前 `latest/download` 不可用。
