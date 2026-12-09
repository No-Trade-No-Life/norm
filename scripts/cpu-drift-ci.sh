#!/bin/bash
# cpu-drift-ci —— 终极机器「Norm CPU 定额校准」的入口。
#
# 两种跑法，判据是同一份 scripts/cpu-drift.mjs：
#   ① 本机直接跑：wrangler OAuth 还有效时最省事（读 ~/.wrangler/config/default.toml）。
#   ② 本机凭据不可用（脚本 exit 2 且报 token / account id / 未登录）时，改由 GitHub Actions
#      跑同一份脚本（workflow: cpu-drift.yml，用 CI 的 CLOUDFLARE_API_TOKEN），再把脚本的
#      系数行与退出码取回来。
# 阈值、窗口方向、MIN_INVOCATIONS 全部由脚本决定；这里既不放宽，也不把失败当成功。
#
# 退出码与脚本一致：0 通过 / 1 漂移（要改 cpu_base、cpu_per_kb）/ 2 凭据或环境问题。
set -uo pipefail
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}

REPO=${NORM_REPO:-No-Trade-No-Life/norm}
WORKFLOW=${NORM_CPU_DRIFT_WORKFLOW:-cpu-drift.yml}
REF=${NORM_CPU_DRIFT_REF:-main}
NORM_DIR=${NORM_DIR:-$HOME/Projects/norm}
HOURS=${CPU_DRIFT_HOURS:-6}
SCRIPT=$NORM_DIR/scripts/cpu-drift.mjs

# ── ① 本机 ────────────────────────────────────────────────────────────────────
local_out=''
local_rc=2
if [ -f "$SCRIPT" ] && command -v node >/dev/null 2>&1; then
  local_out=$(cd "$NORM_DIR" && node "$SCRIPT" --hours "$HOURS" 2>&1)
  local_rc=$?
  printf '%s\n' "$local_out"
  [ "$local_rc" -eq 0 ] && exit 0
  [ "$local_rc" -eq 1 ] && exit 1
  # 只有「凭据类」失败才回落 CI；定价拉不到、网络断这类环境问题原样报出去。
  if ! printf '%s' "$local_out" | grep -Eqi 'invalid access token|拿不到 account id|没有凭据|authenticat|wrangler login'; then
    exit 2
  fi
  echo '—— 本机 Cloudflare 凭据不可用，改由 CI 跑同一份脚本 ——'
else
  echo '—— 本机没有脚本或 node，直接走 CI ——'
fi

# ── ② CI ──────────────────────────────────────────────────────────────────────
command -v gh >/dev/null 2>&1 || { echo '找不到 gh，无法回落 CI'; exit 2; }

# 触发前记下时间下限（留 60 秒余量给机器时钟偏差），用它认领「本次」的 run，
# 不去猜 id——同一 workflow 可能刚好有上一轮还在队列里。
started=$(date -u -v-60S +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '-60 seconds' +%Y-%m-%dT%H:%M:%SZ)
gh workflow run "$WORKFLOW" -R "$REPO" --ref "$REF" >/dev/null || { echo "触发 CI 失败：gh workflow run $WORKFLOW"; exit 2; }

run=''
for _ in $(seq 1 30); do
  sleep 6
  run=$(gh run list -R "$REPO" --workflow "$WORKFLOW" --limit 20 --json databaseId,createdAt \
        --jq "[.[] | select(.createdAt >= \"$started\")] | first | .databaseId // 0" 2>/dev/null)
  [ -n "$run" ] && [ "$run" != 0 ] && break
  run=''
done
[ -n "$run" ] || { echo "3 分钟内没等到新的 $WORKFLOW 运行（$REPO）"; exit 2; }

state=''
for _ in $(seq 1 90); do
  state=$(gh run view "$run" -R "$REPO" --json status,conclusion --jq '.status + "/" + (.conclusion // "")' 2>/dev/null)
  case "$state" in completed/*) break ;; esac
  sleep 10
done
case "$state" in
  completed/*) ;;
  *) echo "CI 运行 $run 15 分钟内没结束（状态 ${state:-unknown}）：https://github.com/$REPO/actions/runs/$run"; exit 2 ;;
esac

# 日志包在 run 结束后要几秒才生成，刚完成就取会很干净地拿到空字符串——重试到出现 EXIT=
# 为止（实测 1 次就够，但不能假设）。取不到也不影响判定：工作流最后一步就是
# `exit <脚本退出码>`，所以 run 成功 ⟺ 脚本 exit 0。
log=''
for _ in $(seq 1 8); do
  sleep 4
  log=$(gh run view "$run" -R "$REPO" --log 2>/dev/null \
    | perl -pe 's/\e\[[0-9;]*[A-Za-z]//g' \
    | cut -f3- \
    | grep -E '窗口|定额|应收|系数|建议|EXIT=|✓|✗|失败|错误|Error' || true)
  printf '%s' "$log" | grep -q 'EXIT=' && break
done

printf '%s\n' "$log" | grep -v 'EXIT=' | sed '/^[[:space:]]*$/d'
echo "CI 运行：https://github.com/$REPO/actions/runs/$run"

conclusion=${state#completed/}
code=$(printf '%s\n' "$log" | grep -o 'EXIT=[0-9]*' | tail -1 | cut -d= -f2)
if [ -n "$code" ]; then
  exit "$code"
fi
if [ "$conclusion" = success ]; then
  echo '（日志里暂时没有 EXIT=，但 run 成功——工作流以脚本退出码退出，等价于 exit 0）'
  exit 0
fi
echo "CI 运行 $run 没有给出 EXIT=（结论 $conclusion）—— 当作环境失败"
exit 2
