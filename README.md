# DSH-chajian — DSH 插件备份仓库

这个仓库保存本机 DSH（DeepSeek Harness）用到的全部插件，用于在另一台电脑上快速恢复配置。
**仓库是公开的，所有 API Key / Token / 密钥 / 账号 ID 在提交前都会被替换成 `***REDACTED***`。**

## 目录结构

```
plugins/
  self/        自己做的插件（profile package.json 里 link: 指向的目录）
    dsh-auto-resume/
    dsh-media-gen/
    dsh-tool-trim/
    qq-agent-presets/
    qq-mode-console/
  installed/   下载/安装的插件（npm / git 依赖，从 profile node_modules 复制，不含嵌套 node_modules）
    @anysearch/anysearch-dsh/
    @ebony-vinyl/dsh-our-free-model/
    @ninkch/dsh-infinite-canvas/
    @openviking/dsh-memory-plugin/
    billion-context/
    dsh-aurabot-qq/
    dsh-bizyair/
    dsh-find-plugins/
    dsh-go-workbuddy/
    dsh-living-memory/
    dsh-mobile-plugin/
    dsh-music-panel/
    dsh-ops/
    dsh-plugin-whale-pet/
    dsh-see-now/
    dsh-think-translate/
    dsh-unlag/
    dsh-whale-widget/
profile/       脱敏后的 profile 配置：package.json / cordis.patch.yml / pnpm-workspace.yaml / pnpm-lock.yaml
scripts/       backup.ps1（备份脚本）
manifest.json  本次备份的插件清单与版本
REDACTIONS.md  脱敏记录（哪些文件被替换）
```

## 恢复步骤（新电脑）

1. 克隆仓库：
   ```
   git clone https://github.com/Shifu-Fu/DSH-chajian.git
   ```
2. 把 `plugins/self/*` 复制到新机器的 `%USERPROFILE%\.dsh\plugins\`（或任意目录），
   把 `plugins/installed/*` 复制到新机器 profile 的 `node_modules/` 下。
3. 参考 `profile/package.json` 与 `profile/cordis.patch.yml` 配置 profile；
   其中的 `***REDACTED***` 需要手工填回真实值（API Key、账号 ID 等），或重新登录生成。
4. 缺失的 npm 依赖可让 DSH 插件市场重新安装；自研插件用 `link:` 方式挂载。

## 备份机制

- 脚本：`scripts/backup.ps1`
- 手动运行：
  ```
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\backup.ps1
  ```
- 计划任务：`DSH-chajian Backup`，每 3 天 04:30 自动运行一次。
- 推送令牌运行时从 Windows 凭据管理器 / git credential helper 读取，不写入仓库、不写入脚本。
- 脱敏规则见 `scripts/backup.ps1` 中的 `$script:secretRules`（GitHub token、OpenAI/Google/AWS/Slack 密钥、
  私钥块、以及 `apiKey/secret/token/password/accessKeyId/accessKeySecret` 等赋值形式的 token）。
- 每次运行会重新扫描全仓库文本文件，若发现疑似密钥会在 `backup.log` 里给出 `WARN secret scan hits`。

## 注意

- 下载的插件可能包含上游自带的第三方公共 client secret（如 Gemini CLI 的公开 client secret），
  这些也会被统一替换成 `***REDACTED***`，恢复后如需要可重新安装原版插件。
- 备份不包含 DSH 本体、session、记忆库、凭据库（`.credentials.yaml`）等个人数据。
