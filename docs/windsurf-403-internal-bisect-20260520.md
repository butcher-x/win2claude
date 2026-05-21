# Windsurf 403 internal error 二分记录

日期：2026-05-20

## 结论

`API Error: 403 Windsurf upstream error: an internal error occurred` 不是账号池调度本身触发的主问题。

二分结果显示：同一个真实 Claude Code 请求、同一个账号、同一个模型下，只有把 Claude Code 原始 system prompt 原样塞进 Windsurf `GetChatMessage` field 2 时，稳定触发 Windsurf 上游 `permission_denied + an internal error occurred`。

当前默认路径已经过滤 Claude Code identity / billing / long agent system prompt 后再发给 Windsurf。过滤后：

- 好账号 `acc_mpdwe1gf_3pmfuj` 的 `raw-current` 成功返回 200。
- 原样未过滤 `raw-system-unfiltered` 在两个账号上都返回 internal error。
- 另一个账号 `acc_mpdwcvju_c4et7t` 当前所有正常 case 都是模型 rate limit，不能用来判断请求协议是否正确。

## 关键证据

脚本：

```bash
npm run wind:bisect403 -- --parallel 4 --out .tmp/wind-bisect-403-live.json
```

输入 capture：

```text
.tmp/request-captures/req_6641b57e-bfcd-4dda-82ce-06d7138f6f2a/raw-body.json
```

关键行：

```text
acc_mpdwe1gf_3pmfuj raw-current           200 ok     prompt_chars=113
acc_mpdwe1gf_3pmfuj raw-system-unfiltered 502 error  prompt_chars=26633 upstream internal
acc_mpdwcvju_c4et7t raw-current           429 rate_limit
acc_mpdwcvju_c4et7t raw-system-unfiltered 502 error  prompt_chars=26633 upstream internal
```

`raw-current` 和 `raw-system-unfiltered` 的主要区别：

- `raw-current`：renderer 过滤 Claude Code identity system prompt，只发默认 Cascade prompt。
- `raw-system-unfiltered`：诊断开关 `systemFilter=false`，把 Claude Code 原始 26k system 原样发给 Windsurf。

## 代码决策

1. 默认不做 thinking -> non-thinking 自动降级。模型降级会掩盖真实问题，也会把协议问题误诊成账号池调度问题。
2. `permission_denied + internal error` 不再映射成 Anthropic `authentication_error`。它现在映射为 upstream `api_error` / 502，避免 Claude Code 误提示 `/login`。
3. `permission_denied + rate limit` 仍映射为 429 `rate_limit_error`。
4. 诊断脚本固定账号直连上游，不走账号池调度，因此可以区分账号额度、请求形状和协议字段问题。

## 复现命令

完全离线看每个 case 的渲染形状：

```bash
npm run wind:bisect403 -- --dryRun 1 --parallel 4 --out .tmp/wind-bisect-dryrun.json
```

真实上游二分：

```bash
npm run wind:bisect403 -- --parallel 4 --out .tmp/wind-bisect-403-live.json
```

只测某个账号：

```bash
npm run wind:bisect403 -- --account acc_mpdwe1gf_3pmfuj --parallel 2
```

## 当前剩余问题

当前 3046 实测不再是 `/login` 误报，但 Claude CLI 可能连续重试并收到 upstream 502。服务端日志显示这些 502 是 Windsurf 上游 internal error，不是本地鉴权失败。

下一步应该继续二分新的 502 触发条件，重点看真实 Claude CLI 新 capture 与成功的 `raw-current` capture 的差异，而不是再改账号池调度。
