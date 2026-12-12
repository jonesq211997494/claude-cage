// Cage Doctor (10-point health check + one-click auto-heal), MCP Server Manager, and Token Usage Analytics.
// Inspired by open-source Claude Cage (doctor / MCP plugins / usage observability), tailored for VPS Track 1 isolation.
import { ACTIVE_ENV_SOURCE_CMD, shellQuote } from "./claude-accounts.mjs";

const SAFE_MCP_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const QUOTA_CACHE_TTL_MS = 60_000;
const QUOTA_MIN_FORCE_INTERVAL_MS = 15_000;

function pickQuotaPercent(bucket) {
  if (!bucket || typeof bucket !== "object") return null;
  const raw = bucket.utilization_precise ?? bucket.percent_precise ?? bucket.utilization ?? bucket.percent;
  const num = Number(raw);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.max(0, Math.min(100, Math.round(num * 10) / 10));
  return {
    percent: clamped,
    percentInt: Math.round(clamped),
    remainingPercent: Math.max(0, Math.round((100 - clamped) * 10) / 10),
    resetsAt: typeof bucket.resets_at === "string" ? bucket.resets_at : null,
    severity: bucket.severity || (clamped >= 90 ? "critical" : clamped >= 75 ? "warning" : "normal"),
    lockedReason: bucket.locked_reason || null,
  };
}

/**
 * Normalizes raw Anthropic /api/oauth/usage JSON into a clean, secret-free schema for Cage UI.
 */
export function normalizeAccountQuotaPayload(raw = {}, meta = {}) {
  const data = raw && typeof raw === "object" ? raw : {};
  const limitsArr = Array.isArray(data.limits) ? data.limits : [];
  const findLimit = (kind) => limitsArr.find((x) => x && x.kind === kind) || null;

  const fiveHour = pickQuotaPercent(data.five_hour || findLimit("session"));
  const sevenDay = pickQuotaPercent(data.seven_day || findLimit("weekly_all"));

  const modelLimitDefs = [
    { key: "seven_day_sonnet", label: "Sonnet 7天额度" },
    { key: "seven_day_opus", label: "Opus 7天额度" },
    { key: "seven_day_cowork", label: "Cowork 7天额度" },
    { key: "seven_day_oauth_apps", label: "OAuth 应用 7天额度" },
  ];
  const modelLimits = [];
  for (const def of modelLimitDefs) {
    const parsed = pickQuotaPercent(data[def.key]);
    if (parsed) modelLimits.push({ key: def.key, label: def.label, ...parsed });
  }

  const extraRaw = data.extra_usage && typeof data.extra_usage === "object" ? data.extra_usage : null;
  const spendRaw = data.spend && typeof data.spend === "object" ? data.spend : null;
  const extraEnabled = Boolean(extraRaw?.is_enabled || spendRaw?.enabled);
  const extraUsage = {
    enabled: extraEnabled,
    utilization: extraRaw?.utilization != null ? Number(extraRaw.utilization) : (spendRaw?.percent != null ? Number(spendRaw.percent) : null),
    usedCredits: extraRaw?.used_credits != null ? Number(extraRaw.used_credits) : null,
    monthlyLimit: extraRaw?.monthly_limit != null ? Number(extraRaw.monthly_limit) : null,
    currency: extraRaw?.currency || spendRaw?.used?.currency || "USD",
    spendLimitReached: Boolean(extraRaw?.spend_limit_reached),
  };

  const breakdownRows = Array.isArray(data.seven_day_breakdown?.rows) ? data.seven_day_breakdown.rows : [];
  const breakdown = breakdownRows
    .filter((r) => r && typeof r === "object")
    .map((r) => ({
      key: String(r.key || ""),
      label: String(r.display_name || r.key || ""),
      sharePercent: Math.max(0, Math.min(100, Number(r.percent || 0))),
      limitPercent: Math.max(0, Math.min(100, Number(r.percent_of_limit || 0))),
    }));

  return {
    ok: true,
    supported: true,
    fetchedAt: Number(meta.fetchedAt || Date.now()),
    accountId: String(meta.accountId || "default"),
    email: String(meta.email || ""),
    subscriptionType: String(meta.subscriptionType || ""),
    rateLimitTier: String(meta.rateLimitTier || ""),
    fiveHour,
    sevenDay,
    modelLimits,
    extraUsage,
    breakdown,
    breakdownAsOf: data.seven_day_breakdown?.as_of || null,
  };
}

export const MCP_PRESETS = [
  {
    id: "context7",
    name: "context7",
    title: "Context7 官方文档检索",
    description: "实时拉取最新版开源库 / 框架官方文档与 API 示例，显著减少代码幻觉。",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    category: "开发",
  },
  {
    id: "sequential-thinking",
    name: "sequential-thinking",
    title: "Sequential Thinking 深度推理",
    description: "为复杂科研推演、架构设计与多步排错提供结构化思考链工具。",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-sequential-thinking"],
    category: "科研/推理",
  },
  {
    id: "fetch",
    name: "fetch",
    title: "Fetch 网页内容抓取",
    description: "经由轨道 1 指定出口安全抓取网页正文并转为 Markdown 供 Claude 分析。",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-fetch"],
    category: "检索",
  },
  {
    id: "memory",
    name: "memory",
    title: "Knowledge Graph 持久记忆",
    description: "基于实体关系图的跨会话长期知识库，适合大型项目与论文写作。",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-memory"],
    category: "记忆",
  },
  {
    id: "playwright",
    name: "playwright",
    title: "Playwright 浏览器自动化",
    description: "允许 Claude 操控隔离环境内浏览器进行页面验证、截图与数据采集。",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest", "--headless"],
    category: "自动化",
  },
];

export function parseLastJsonLine(stdout, fallback = null) {
  const raw = String(stdout || "").trim();
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {}
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch {}
  }
  return fallback;
}

export function parseClaudeMcpListOutput(rawText) {
  const statusMap = new Map();
  for (const rawLine of String(rawText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^checking\b/i.test(line)) continue;
    // Matches lines like: "context7: npx -y @upstash/context7-mcp - ✓ Connected" or "claude.ai Claude Docs: https://... - ✔ Connected"
    const m = line.match(/^(.+?):\s+(.+?)\s+-\s+([✓✔✗✘✖⚠!]?)\s*(.+)$/);
    if (m) {
      const name = m[1].trim();
      const target = m[2].trim();
      const badge = (m[3] + " " + m[4]).trim();
      const connected = /[✓✔]|connected/i.test(badge) && !/disconnect|fail|error|✘|✗|✖/i.test(badge);
      const failed = /[✗✘✖]|fail|error|timeout/i.test(badge);
      statusMap.set(name, {
        name,
        target,
        status: connected ? "connected" : failed ? "failed" : "unknown",
        statusText: badge,
      });
    }
  }
  return statusMap;
}

export function validateMcpAddPayload(body = {}) {
  const name = String(body.name || "").trim();
  if (!SAFE_MCP_NAME_RE.test(name)) {
    return { ok: false, error: "MCP 名称仅支持字母、数字、点、下划线和连字符（最多 64 位）" };
  }
  const scope = ["user", "local"].includes(body.scope) ? body.scope : "user";
  const transport = ["stdio", "http", "sse"].includes(body.transport) ? body.transport : "stdio";

  let config;
  if (transport === "stdio") {
    const command = String(body.command || "").trim();
    if (!command || /[\r\n\0]/.test(command)) {
      return { ok: false, error: "请填写有效的启动命令（如 npx、uvx、python3）" };
    }
    const rawArgs = Array.isArray(body.args)
      ? body.args.map((a) => String(a))
      : String(body.args || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean);
    if (rawArgs.some((a) => /[\r\n\0]/.test(a))) {
      return { ok: false, error: "启动参数包含非法换行符" };
    }
    config = { type: "stdio", command, args: rawArgs };
    if (body.env && typeof body.env === "object" && !Array.isArray(body.env)) {
      const envObj = {};
      for (const [k, v] of Object.entries(body.env)) {
        const kk = String(k).trim();
        const vv = String(v ?? "").trim();
        if (!kk || !vv) continue;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(kk) || /[\r\n\0]/.test(vv)) {
          return { ok: false, error: `环境变量 ${kk} 格式不合法` };
        }
        envObj[kk] = vv;
      }
      if (Object.keys(envObj).length > 0) config.env = envObj;
    }
  } else {
    const url = String(body.url || "").trim();
    if (!/^https?:\/\/[^\s]+$/i.test(url)) {
      return { ok: false, error: "远程 MCP URL 必须以 http:// 或 https:// 开头" };
    }
    config = { type: transport, url };
    if (body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)) {
      const hdrs = {};
      for (const [k, v] of Object.entries(body.headers)) {
        const kk = String(k).trim();
        const vv = String(v ?? "").trim();
        if (!kk || !vv || /[\r\n\0]/.test(kk) || /[\r\n\0]/.test(vv)) continue;
        hdrs[kk] = vv;
      }
      if (Object.keys(hdrs).length > 0) config.headers = hdrs;
    }
  }
  return { ok: true, name, scope, config };
}

export function createDoctorAndMcp({
  sshRun,
  spawnSsh,
  isVmRunning,
  getConnMode,
  collectStatus,
  accountManager,
  getMountDaemonStatus,
  ensureLiveWinMount,
  loadLiveMounts,
  readWinProxyCleanStatus,
  inspectLocalVmTraces,
  cleanLocalVmTraces,
  resetTunnels,
  refreshAcpEndpoint,
  onQuotaUpdated = null,
} = {}) {
  async function runDoctor() {
    const checkedAt = Date.now();
    const isVps = getConnMode() === "vps";
    const checks = [];

    const [winProxy, traces, vmRunning] = await Promise.all([
      readWinProxyCleanStatus().catch(() => ({ winProxyClean: true, proxyEnable: 0, envDirty: [] })),
      Promise.resolve().then(() => inspectLocalVmTraces()).catch(() => ({ knownHostsEntries: 0, vmLogFiles: 0, tempFiles: 0 })),
      isVmRunning().catch(() => false),
    ]);

    const traceTotal = (traces.knownHostsEntries || 0) + (traces.vmLogFiles || 0) + (traces.tempFiles || 0);
    checks.push({
      id: "win_clean",
      title: "Windows 宿主机零代理与痕迹洁净度",
      status: !winProxy.winProxyClean ? "fail" : traceTotal > 0 ? "warn" : "pass",
      summary: !winProxy.winProxyClean
        ? "检测到 Windows 系统代理或环境变量代理"
        : traceTotal > 0
          ? `宿主零代理，但存在 ${traceTotal} 条本地 VM 痕迹`
          : "宿主机零代理、零残留痕迹",
      detail: `ProxyEnable=${winProxy.proxyEnable ?? 0} · 环境变量=${(winProxy.envDirty || []).join(",") || "无"} · known_hosts=${traces.knownHostsEntries} · VM日志=${traces.vmLogFiles}`,
      ...(traceTotal > 0 ? { fixAction: "clean-local-traces", fixLabel: "一键清痕" } : {}),
    });

    if (!vmRunning) {
      checks.push({
        id: "host_reachability",
        title: isVps ? "远端 VPS SSH 连通性" : "本地隔离虚拟机运行状态",
        status: "fail",
        summary: isVps ? "无法连接远端 VPS" : "本地虚拟机尚未开机",
        detail: "请检查主机连接或先点击开机后再执行完整体检。",
      });
      return summarizeDoctor(checks, checkedAt);
    }

    // Parallel live probe: collectStatus + VPS deep inspection + mount daemon
    const deepCmd = `
      RES=$(systemctl is-active systemd-resolved 2>/dev/null || true); [ -z "$RES" ] && RES=inactive
      POL=$(test -f /etc/chromium/policies/managed/claude-privacy.json && echo ok || echo missing)
      RULE=$(ip -4 rule show 2>/dev/null | grep -q "uidrange 1000-1000 lookup 100" && echo ok || echo missing)
      RT100=$(ip -4 route show table 100 2>/dev/null | grep -q "default dev tun0" && echo ok || echo missing)
      CN_FONTS=$(fc-list :lang=zh-cn family 2>/dev/null | grep -iE 'Noto.*SC|WenQuanYi|SimSun|Microsoft YaHei|PingFang|Source Han' | wc -l || echo 0)
      DBUS_CNT=$(pgrep -u dev -x dbus-daemon 2>/dev/null | wc -l || echo 0)
      PORTAL_CNT=$(pgrep -u dev -f 'xdg-(desktop|permission|document)-portal' 2>/dev/null | wc -l || echo 0)
      ORPHAN_DBUS=$(ps -u dev -o pid=,ppid=,args= 2>/dev/null | awk '$2 == 1 && /dbus-daemon/ && !/--address=systemd:/ {c++} END{print c+0}')
      ORPHAN_PORTAL=$(ps -u dev -o pid=,ppid=,comm= 2>/dev/null | awk '$2 == 1 && $3 ~ /^xdg-(desktop|permission|document)/ {c++} END{print c+0}')
      MNT_OK=$(/usr/local/bin/claude-win-mount.sh status 2>/dev/null) || MNT_OK=UNKNOWN
      SEAT=$(test -x /usr/local/libexec/claude-cage-seat && /usr/local/libexec/claude-cage-seat status 2>/dev/null || echo '{}')
      jq -cn \
        --arg res "$RES" --arg pol "$POL" --arg rule "$RULE" --arg rt100 "$RT100" \
        --argjson cn "$CN_FONTS" --argjson dbus "$DBUS_CNT" --argjson portal "$PORTAL_CNT" \
        --argjson odbus "$ORPHAN_DBUS" --argjson oportal "$ORPHAN_PORTAL" \
        --arg mnt "$MNT_OK" --argjson seat "$SEAT" \
        '{resolved:$res, policy:$pol, uidRule:$rule, route100:$rt100, cnFonts:$cn, dbusCount:$dbus, portalCount:$portal, orphanDbus:$odbus, orphanPortal:$oportal, winMount:$mnt, seat:$seat}'
    `;

    const [st, deepRes, accRes, mountDaemon] = await Promise.all([
      collectStatus(true).catch(() => null),
      sshRun(deepCmd, 15000).catch(() => ({ ok: false, stdout: "" })),
      accountManager.getStatus().catch(() => null),
      isVps ? getMountDaemonStatus({ live: true }).catch(() => null) : Promise.resolve(null),
    ]);

    const deep = deepRes?.ok ? (parseLastJsonLine(deepRes.stdout, {}) || {}) : {};

    // 1. Track 1 Tunnel
    const tunOk = st?.singBox === "active" && st?.tun === "up";
    checks.push({
      id: "track1_tunnel",
      title: "轨道 1 加密隧道 (sing-box + tun0)",
      status: tunOk ? "pass" : "fail",
      summary: tunOk ? "sing-box 运行中 · tun0 虚拟网卡在线" : `异常：sing-box=${st?.singBox || "?"} · tun0=${st?.tun || "?"}`,
      detail: `延迟 ${st?.latencyMs ?? "--"} ms · 内存 ${st?.memUse || "-"} · 磁盘 ${st?.diskUse || "-"}`,
    });

    // 2. Kill Switch & Policy Routing
    const ksOk = st?.killSwitch === "active" && (!isVps || (deep.uidRule === "ok" && deep.route100 === "ok"));
    checks.push({
      id: "kill_switch",
      title: "内核级 nftables Kill Switch 与策略路由",
      status: ksOk ? "pass" : "fail",
      summary: ksOk ? "Kill Switch 生效 · uid 1000 策略路由锁定 tun0" : "Kill Switch 或策略路由规则缺失",
      detail: `nft=${st?.killSwitch || "?"} · uidRule=${deep.uidRule || "?"} · table100=${deep.route100 || "?"}`,
    });

    // 3. DNS / IPv6 / systemd-resolved / Chromium policy
    const leakOk = Boolean(st?.ipv6Disabled) && st?.dns === "locked" && deep.resolved !== "active" && deep.policy === "ok";
    checks.push({
      id: "leak_locks",
      title: "IPv6 / DNS / systemd-resolved / 浏览器隐私锁",
      status: leakOk ? "pass" : (st?.ipv6Disabled && st?.dns === "locked" && deep.resolved !== "active" ? "warn" : "fail"),
      summary: leakOk ? "IPv6 已禁 · 1.1.1.1 锁定 · resolved 已停 · 隐私策略就绪" : "存在防泄漏配置缺口",
      detail: `IPv6禁用=${st?.ipv6Disabled ? "是" : "否"} · DNS=${st?.dns || "?"} · systemd-resolved=${deep.resolved || "?"} · Chromium策略=${deep.policy || "?"}`,
    });

    // 4. Exit IP & Timezone & Fraud Score
    const ipOk = Boolean(st?.exitIp) && (!isVps || (st.country === "TW" && /^AS3462\b/i.test(st.org || "") && st.timezone === "Asia/Taipei"));
    const fraudNum = st?.fraudScore !== "" && st?.fraudScore != null ? Number(st.fraudScore) : null;
    const fraudWarn = fraudNum !== null && fraudNum > 20;
    checks.push({
      id: "exit_ip",
      title: "真实家宽出口 IP 与时区对齐",
      status: !ipOk ? "fail" : fraudWarn ? "warn" : "pass",
      summary: ipOk ? `${st.country} ${st.exitIp} (${(st.org || "").split(" ")[0]}) · 时区 ${st.timezone}` : "出口 IP / ASN / 时区校验未通过",
      detail: `城市=${st?.city || "?"} · IP时区=${st?.ipTimezone || "?"} · Scamalytics欺诈分=${fraudNum ?? "未知"}`,
    });

    // 5. Font parity
    const cnFonts = Number(deep.cnFonts || 0);
    checks.push({
      id: "fonts",
      title: "中文字体指纹合规检查",
      status: cnFonts === 0 ? "pass" : "warn",
      summary: cnFonts === 0 ? "0 个黑名单简体中文字体" : `检测到 ${cnFonts} 个简体中文字体`,
      detail: "保持与台湾繁体环境（zh-TW）一致的字体指纹。",
    });

    // 6. Claude Auth & Shared History
    const activeAcc = (accRes?.accounts || []).find((a) => a.id === accRes?.activeId) || null;
    const loggedIn = Boolean(activeAcc?.loggedIn ?? st?.claudeLoggedIn);
    checks.push({
      id: "claude_auth",
      title: "Claude CLI 登录态与多账号上下文共享",
      status: loggedIn ? "pass" : "warn",
      summary: loggedIn
        ? `已登录 · ${activeAcc?.name || "默认主号"}${activeAcc?.subscriptionType ? ` (${activeAcc.subscriptionType.toUpperCase()})` : ""}`
        : "Claude CLI 尚未登录（不影响已登录的 Desktop）",
      detail: `${activeAcc?.email ? activeAcc.email + " · " : ""}${accRes?.sharedHistory ? `上下文全局共享 (${accRes.sharedSessionCount ?? 0} 会话)` : "按账号隔离"} · CLI ${st?.claudeVersion || "-"}`,
      fixAction: "refresh-auth-snapshot",
      fixLabel: "同步给 AgentCollab",
    });

    // 7. Process Leak Inspection (dbus-daemon / xdg-desktop-portal orphans!)
    const orphanDbus = Number(deep.orphanDbus || 0);
    const orphanPortal = Number(deep.orphanPortal || 0);
    const totalOrphans = orphanDbus + orphanPortal;
    checks.push({
      id: "dbus_leaks",
      title: "VPS 后台进程与 D-Bus 泄漏体检",
      status: totalOrphans === 0 ? "pass" : totalOrphans > 10 ? "fail" : "warn",
      summary: totalOrphans === 0
        ? `洁净（dbus=${deep.dbusCount ?? 0} · portal=${deep.portalCount ?? 0}）`
        : `发现 ${orphanDbus} 个孤儿 dbus-daemon 与 ${orphanPortal} 个孤儿 portal 进程泄漏`,
      detail: "已修复 Desktop/Browser 启动脚本复用 systemd 用户总线；点击右侧按钮可安全回收历史残留进程，不影响正在运行的程序。",
      ...(totalOrphans > 0 ? { fixAction: "clean-dbus-leaks", fixLabel: `一键清理 (${totalOrphans})` } : {}),
    });

    // 8. Live Windows Mount & Background Daemon (VPS mode)
    const liveMounts = loadLiveMounts();
    if (isVps) {
      const hasMounts = liveMounts.length > 0;
      const standby = mountDaemon?.running && mountDaemon.keepMounted === false && mountDaemon.tunnelUp === false;
      const mntHealthy = !hasMounts || standby || (mountDaemon?.running && mountDaemon.tunnelUp === true && deep.winMount === "MOUNTED");
      checks.push({
        id: "live_mount",
        title: "本机零上传直连挂载 (WebDAV + rclone FUSE)",
        status: mntHealthy ? "pass" : "warn",
        summary: !hasMounts
          ? "未配置直连目录（按需添加）"
          : standby ? "文件通道按需待命，尚未连接" : mntHealthy
            ? `健康已挂载（${liveMounts.length} 个目录 · 守护 PID ${mountDaemon.pid}）`
            : `挂载未就绪（守护=${mountDaemon?.running ? "运行" : "停止"} · VPS=${deep.winMount || "UNMOUNTED"}）`,
        detail: hasMounts ? liveMounts.map((m) => `${m.name} (${m.readOnly ? "RO" : "RW"})`).join(" · ") : "可在「项目双向同步」添加本机目录直连挂载。",
        ...(hasMounts && !mntHealthy ? { fixAction: "restart-mount", fixLabel: "一键重建挂载" } : {}),
      });
    }

    // 9. Seat Locks
    const seat = deep.seat || {};
    const busyParts = [
      seat.desktopRunning ? "Desktop" : "",
      seat.ptyClaudeBusy ? "CLI终端" : "",
      seat.collabBusy ? "Collab协同" : "",
      seat.localVmActive ? "本地VM" : "",
    ].filter(Boolean);
    checks.push({
      id: "seat_locks",
      title: "单端防并发席位互斥锁",
      status: busyParts.length <= 1 ? "pass" : "warn",
      summary: busyParts.length === 0 ? "全部空闲（随时可启动任一端）" : `当前占用：${busyParts.join(" + ")}`,
      detail: "保障 Claude Desktop / CLI / AgentCollab / 本地 VM 严格单入口防封。",
    });

    const basicMissing = !st || !st.sshReady || st.healthIssue === 'probe-incomplete';
    const missing = {
      track1_tunnel: basicMissing,
      kill_switch: basicMissing || (isVps && (!deep.uidRule || !deep.route100)),
      leak_locks: basicMissing || !deep.policy || !deep.resolved,
      exit_ip: !st?.exitIp,
      fonts: !Number.isFinite(deep.cnFonts),
      claude_auth: typeof activeAcc?.loggedIn !== 'boolean' && typeof st?.claudeLoggedIn !== 'boolean',
      dbus_leaks: !Number.isFinite(deep.orphanDbus) || !Number.isFinite(deep.orphanPortal),
      live_mount: liveMounts.length && (typeof mountDaemon?.running !== 'boolean' || mountDaemon?.unknown ||
        (!(mountDaemon?.keepMounted === false && mountDaemon?.tunnelUp === false) && !['MOUNTED','UNMOUNTED'].includes(deep.winMount))),
      seat_locks: !['desktopRunning','ptyClaudeBusy','collabBusy','localVmActive'].every(k => typeof seat[k] === 'boolean'),
    };
    for (const check of checks) if (missing[check.id]) {
      check.status='unknown'; check.summary='未取得完整结果，请重新核验';
      check.detail='本项未确认，不视为通过，也不据此建议重建。';
      delete check.fixAction; delete check.fixLabel;
    }
    return summarizeDoctor(checks, checkedAt);
  }

  function summarizeDoctor(checks, checkedAt) {
    const passCount = checks.filter((c) => c.status === "pass").length;
    const warnCount = checks.filter((c) => c.status === "warn").length;
    const failCount = checks.filter((c) => c.status === "fail").length;
    const unknownCount = checks.filter(c => c.status === 'unknown').length;
    const score = unknownCount ? null : checks.length > 0 ? Math.round(((passCount + warnCount * 0.5) / checks.length) * 100) : 0;
    const nextActions = checks
      .filter((c) => c.fixAction)
      .map((c) => ({ id: c.id, action: c.fixAction, label: c.fixLabel, reason: c.summary }));
    return {
      ok: failCount === 0 && unknownCount === 0,
      unknownCount,
      score,
      passCount,
      warnCount,
      failCount,
      checks,
      nextActions,
      checkedAt,
    };
  }

  async function runDoctorFix(action) {
    const act = String(action || "").trim();
    if (act === "clean-dbus-leaks") {
      // Strictly kill ONLY PPID=1 orphan dbus-daemon (excluding systemd user bus) and PPID=1 orphan xdg-*-portal
      const py = `
import json, os, signal, subprocess
uid = os.getuid()
out = subprocess.check_output(["ps", "-u", str(uid), "-o", "pid=,ppid=,args="], text=True)
killed_dbus = 0
killed_portal = 0
for line in out.splitlines():
    parts = line.strip().split(None, 2)
    if len(parts) < 3: continue
    pid, ppid, cmd = int(parts[0]), int(parts[1]), parts[2]
    if ppid != 1: continue
    if "dbus-daemon" in cmd and "--address=systemd:" not in cmd:
        try: os.kill(pid, signal.SIGTERM); killed_dbus += 1
        except OSError: pass
    elif any(k in cmd for k in ("xdg-desktop-portal", "xdg-permission-store", "xdg-document-portal")):
        try: os.kill(pid, signal.SIGTERM); killed_portal += 1
        except OSError: pass
print(json.dumps({"ok": True, "killedDbus": killed_dbus, "killedPortals": killed_portal}))
`;
      const r = await sshRun(`python3 -c ${shellQuote(py)}`, 12000);
      const parsed = parseLastJsonLine(r.stdout, { ok: false });
      if (!r.ok || !parsed.ok) return { ok: false, error: (r.stderr || "清理泄漏进程失败").trim() };
      return {
        ok: true,
        message: `已安全回收 ${parsed.killedDbus} 个僵尸 dbus-daemon 与 ${parsed.killedPortals} 个孤儿 portal 进程（运行中的程序不受影响）`,
        detail: parsed,
      };
    }
    if (act === "restart-mount") {
      const r = await ensureLiveWinMount({ reuse: false });
      return {
        ok: Boolean(r?.ok),
        message: r?.ok ? "后台直连挂载已重新建立并验证健康" : (r?.error || "重建挂载失败"),
        error: r?.ok ? "" : (r?.error || "重建挂载失败"),
      };
    }
    if (act === "reset-tunnels") {
      resetTunnels();
      return { ok: true, message: "已重置本地 VNC 与隔离浏览器 SSH 隧道" };
    }
    if (act === "refresh-auth-snapshot") {
      refreshAcpEndpoint();
      const st = await accountManager.getStatus();
      return {
        ok: Boolean(st?.ok),
        message: st?.ok ? "已刷新云端登录态并同步快照给 AgentCollab" : (st?.error || "刷新账号状态失败"),
        error: st?.ok ? "" : (st?.error || "刷新账号状态失败"),
      };
    }
    if (act === "clean-local-traces") {
      const cleanup = await cleanLocalVmTraces();
      return {
        ok: true,
        message: `已清理 known_hosts ${cleanup.knownHostsRemoved} 条、VM 日志 ${cleanup.vmLogsRemoved} 个并刷新 DNS`,
        cleanup,
      };
    }
    return { ok: false, error: `未知的修复动作：${act}` };
  }

  // ---------- MCP Server Manager ----------
  async function listMcpServers() {
    if (!(await isVmRunning())) {
      return { ok: false, error: "主机未就绪", servers: [], presets: MCP_PRESETS };
    }
    const py = `
import json, os, subprocess
cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "/home/dev/.claude"
def load_json(p):
    if os.path.isfile(p):
        try:
            with open(p, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception: pass
    return {}

servers = {}
def absorb(d, scope_label):
    if not isinstance(d, dict): return
    for name, cfg in d.items():
        if not isinstance(cfg, dict): continue
        env_keys = sorted(list((cfg.get("env") or {}).keys())) if isinstance(cfg.get("env"), dict) else []
        header_keys = sorted(list((cfg.get("headers") or {}).keys())) if isinstance(cfg.get("headers"), dict) else []
        servers[name] = {
            "name": name,
            "scope": scope_label,
            "type": str(cfg.get("type") or ("http" if cfg.get("url") else "stdio")),
            "command": str(cfg.get("command") or ""),
            "args": cfg.get("args") if isinstance(cfg.get("args"), list) else [],
            "url": str(cfg.get("url") or ""),
            "envKeys": env_keys,
            "headerKeys": header_keys,
            "removable": True,
        }

for p, sc in [
    ("/home/dev/.claude.json", "user"),
    (os.path.join(cfg_dir, ".claude.json"), "user"),
    (os.path.join(cfg_dir, "settings.json"), "settings"),
]:
    obj = load_json(p)
    absorb(obj.get("mcpServers"), sc)

raw_list = ""
try:
    r = subprocess.run(["/home/dev/.local/bin/claude", "mcp", "list"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=18)
    raw_list = (r.stdout or "") + "\\n" + (r.stderr or "")
except Exception as e:
    raw_list = f"ERR: {e}"

print(json.dumps({"ok": True, "servers": list(servers.values()), "rawList": raw_list}, ensure_ascii=False))
`;
    const r = await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; python3 -c ${shellQuote(py)}`, 24000);
    const parsed = parseLastJsonLine(r.stdout, null);
    if (!parsed || !parsed.ok) {
      return { ok: false, error: (r.stderr || r.stdout || "无法读取 MCP 列表").trim(), servers: [], presets: MCP_PRESETS };
    }
    const liveMap = parseClaudeMcpListOutput(parsed.rawList);
    const byName = new Map();
    for (const s of parsed.servers || []) {
      const live = liveMap.get(s.name);
      byName.set(s.name, {
        ...s,
        status: live?.status || "configured",
        statusText: live?.statusText || "已配置",
      });
    }
    // Include cloud/built-in connectors shown by `claude mcp list` (e.g. claude.ai Claude Docs)
    for (const [name, live] of liveMap.entries()) {
      if (!byName.has(name)) {
        byName.set(name, {
          name,
          scope: "cloud",
          type: /^https?:\/\//i.test(live.target) ? "http" : "stdio",
          command: /^https?:\/\//i.test(live.target) ? "" : live.target,
          args: [],
          url: /^https?:\/\//i.test(live.target) ? live.target : "",
          envKeys: [],
          headerKeys: [],
          removable: !name.startsWith("claude.ai "),
          status: live.status,
          statusText: live.statusText,
        });
      }
    }
    const servers = [...byName.values()];
    const installedNames = new Set(servers.map((s) => s.name));
    const presets = MCP_PRESETS.map((p) => ({ ...p, installed: installedNames.has(p.name) }));
    return { ok: true, servers, presets };
  }

  async function addMcpServer(body) {
    const v = validateMcpAddPayload(body);
    if (!v.ok) return v;
    if (!(await isVmRunning())) return { ok: false, error: "主机未就绪" };
    // Pipe JSON via stdin to `claude mcp add-json -s <scope> <name> -` so secrets never appear in argv!
    const remoteCmd = `${ACTIVE_ENV_SOURCE_CMD} || true; /home/dev/.local/bin/claude mcp add-json -s ${shellQuote(v.scope)} ${shellQuote(v.name)} -`;
    const runRes = await new Promise((resolve) => {
      const child = spawnSsh(remoteCmd);
      let stdout = "";
      let stderr = "";
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { child.kill(); } catch {}
        resolve({ ok: false, error: "添加 MCP 服务器超时" });
      }, 20000);
      child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
      child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
      child.on("error", (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok: false, error: err?.message || "SSH 执行失败" });
      });
      child.on("close", (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() });
      });
      try {
        child.stdin.end(JSON.stringify(v.config) + "\n");
      } catch {
        try { child.stdin.end(); } catch {}
      }
    });
    if (!runRes.ok) {
      return { ok: false, error: runRes.stderr || runRes.stdout || runRes.error || "添加 MCP 失败" };
    }
    const listed = await listMcpServers();
    return { ...listed, added: v.name };
  }

  async function removeMcpServer({ name, scope = "user" } = {}) {
    const cleanName = String(name || "").trim();
    if (!SAFE_MCP_NAME_RE.test(cleanName)) return { ok: false, error: "无效 MCP 名称" };
    if (!(await isVmRunning())) return { ok: false, error: "主机未就绪" };
    const cleanScope = ["user", "local"].includes(scope) ? scope : "user";
    const cmd = `${ACTIVE_ENV_SOURCE_CMD} || true; /home/dev/.local/bin/claude mcp remove -s ${shellQuote(cleanScope)} ${shellQuote(cleanName)} 2>/dev/null || /home/dev/.local/bin/claude mcp remove ${shellQuote(cleanName)}`;
    const r = await sshRun(cmd, 15000);
    if (!r.ok) return { ok: false, error: (r.stderr || r.stdout || "删除 MCP 失败").trim() };
    const listed = await listMcpServers();
    return { ...listed, removed: cleanName };
  }

  // ---------- Claude Code Token Usage & Cost Summary ----------
  async function getUsageSummary() {
    if (!(await isVmRunning())) return { ok: false, error: "主机未就绪" };
    const py = `
import glob, json, os, time
cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "/home/dev/.claude"
proj_dir = os.path.join(cfg_dir, "projects")
now = time.time()
day_ago = now - 86400
week_ago = now - 7 * 86400

def empty_bucket():
    return {"sessions": 0, "turns": 0, "input": 0, "output": 0, "cacheRead": 0, "cacheCreate": 0, "estCostUsd": 0.0}

def rate_for(model):
    m = (model or "").lower()
    if "opus" in m:
        return (15.0, 75.0, 1.5, 18.75)
    if "haiku" in m:
        return (0.8, 4.0, 0.08, 1.0)
    return (3.0, 15.0, 0.3, 3.75)

today = empty_bucket()
week = empty_bucket()
total = empty_bucket()
models = {}

if os.path.isdir(proj_dir):
    files = glob.glob(os.path.join(proj_dir, "*", "*.jsonl"))
    for fp in files:
        try:
            mt = os.path.getmtime(fp)
        except OSError:
            continue
        in_today = mt >= day_ago
        in_week = mt >= week_ago
        total["sessions"] += 1
        if in_week: week["sessions"] += 1
        if in_today: today["sessions"] += 1
        seen_ids = set()
        try:
            with open(fp, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    if '"usage"' not in line: continue
                    try: obj = json.loads(line)
                    except Exception: continue
                    if obj.get("type") != "assistant": continue
                    msg = obj.get("message") or {}
                    mid = msg.get("id")
                    if mid:
                        if mid in seen_ids: continue
                        seen_ids.add(mid)
                    u = msg.get("usage")
                    if not isinstance(u, dict): continue
                    inp = int(u.get("input_tokens") or 0)
                    out = int(u.get("output_tokens") or 0)
                    cr = int(u.get("cache_read_input_tokens") or 0)
                    cc = int(u.get("cache_creation_input_tokens") or 0)
                    model = str(msg.get("model") or "unknown")
                    r_in, r_out, r_cr, r_cc = rate_for(model)
                    cost = (inp * r_in + out * r_out + cr * r_cr + cc * r_cc) / 1_000_000.0
                    for b, flag in ((total, True), (week, in_week), (today, in_today)):
                        if not flag: continue
                        b["turns"] += 1
                        b["input"] += inp
                        b["output"] += out
                        b["cacheRead"] += cr
                        b["cacheCreate"] += cc
                        b["estCostUsd"] += cost
                    models[model] = models.get(model, 0) + inp + out + cr + cc
        except OSError:
            continue

for b in (today, week, total):
    b["estCostUsd"] = round(b["estCostUsd"], 4)
top_models = sorted([{"model": k, "tokens": v} for k, v in models.items()], key=lambda x: x["tokens"], reverse=True)[:5]
print(json.dumps({"ok": True, "today": today, "week": week, "total": total, "topModels": top_models}, ensure_ascii=False))
`;
    const r = await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; python3 -c ${shellQuote(py)}`, 16000);
    const parsed = parseLastJsonLine(r.stdout, null);
    if (!parsed || !parsed.ok) return { ok: false, error: (r.stderr || "无法读取用量统计").trim() };
    return parsed;
  }

  // ---------- Real-Time Official Claude Account Quota (VPS Track 1 Only, Anti-Rate-Limit Cached) ----------
  let quotaCache = null;
  let quotaCachedAt = 0;
  let quotaRateLimitUntil = 0;
  let quotaInFlight = null;

  function invalidateQuotaCache() {
    quotaCache = null;
    quotaCachedAt = 0;
    quotaRateLimitUntil = 0;
  }

  async function fetchAccountQuotaFromVps() {
    const py = `
import json, os, subprocess, time, urllib.error, urllib.request

cfg_dir = os.environ.get("CLAUDE_CONFIG_DIR") or "/home/dev/.claude"
acc_id = os.environ.get("CLAUDE_CAGE_ACCOUNT_ID") or "default"
creds_path = os.path.join(cfg_dir, ".credentials.json")
email = ""
sub_type = ""
rate_tier = ""

# Read non-secret metadata from ~/.claude.json or cfg_dir/.claude.json
for cp in (os.path.join(cfg_dir, ".claude.json"), "/home/dev/.claude.json"):
    if os.path.isfile(cp):
        try:
            cj = json.load(open(cp, "r", encoding="utf-8"))
            oa = cj.get("oauthAccount") or {}
            if not email and oa.get("emailAddress"):
                email = str(oa.get("emailAddress"))
        except Exception:
            pass

if not os.path.isfile(creds_path):
    print(json.dumps({"ok": True, "supported": False, "reason": "NO_OAUTH_TOKEN", "accountId": acc_id, "email": email}))
    raise SystemExit(0)

try:
    creds = json.load(open(creds_path, "r", encoding="utf-8"))
except Exception as e:
    print(json.dumps({"ok": False, "error": f"读取凭据失败: {e}", "accountId": acc_id}))
    raise SystemExit(0)

oauth = creds.get("claudeAiOauth") or {}
tok = str(oauth.get("accessToken") or "").strip()
sub_type = str(oauth.get("subscriptionType") or "")
rate_tier = str(oauth.get("rateLimitTier") or "")

if not tok:
    print(json.dumps({"ok": True, "supported": False, "reason": "NO_OAUTH_TOKEN", "accountId": acc_id, "email": email, "subscriptionType": sub_type}))
    raise SystemExit(0)

ver = "2.1.337"
try:
    out = subprocess.check_output(["/home/dev/.local/bin/claude", "--version"], stderr=subprocess.DEVNULL, text=True, timeout=4).strip()
    if out:
        ver = out.split()[0]
except Exception:
    pass

req = urllib.request.Request(
    "https://api.anthropic.com/api/oauth/usage",
    headers={
        "Authorization": f"Bearer {tok}",
        "Accept": "application/json",
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": f"claude-code/{ver}",
    },
    method="GET",
)
try:
    with urllib.request.urlopen(req, timeout=12) as resp:
        raw = json.loads(resp.read().decode("utf-8", errors="replace"))
    print(json.dumps({
        "ok": True,
        "supported": True,
        "accountId": acc_id,
        "email": email,
        "subscriptionType": sub_type,
        "rateLimitTier": rate_tier,
        "raw": raw,
    }, ensure_ascii=False))
except urllib.error.HTTPError as e:
    retry_after = 0
    try:
        ra = e.headers.get("Retry-After")
        if ra and str(ra).strip().isdigit():
            retry_after = int(str(ra).strip())
    except Exception:
        pass
    err_body = ""
    try:
        err_body = e.read().decode("utf-8", errors="replace")[:300]
    except Exception:
        pass
    print(json.dumps({
        "ok": False,
        "httpStatus": int(e.code),
        "retryAfter": retry_after,
        "accountId": acc_id,
        "email": email,
        "subscriptionType": sub_type,
        "error": f"HTTP {e.code}: {err_body or e.reason}",
    }, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "accountId": acc_id, "email": email, "error": str(e)}, ensure_ascii=False))
`;
    const r = await sshRun(`${ACTIVE_ENV_SOURCE_CMD} || true; python3 -c ${shellQuote(py)}`, 18000);
    const parsed = parseLastJsonLine(r.stdout, null);
    if (!parsed) {
      return { ok: false, error: (r.stderr || r.stdout || "无法获取官方额度信息").trim() };
    }
    if (parsed.ok && parsed.supported === false) {
      return {
        ok: true,
        supported: false,
        reason: parsed.reason || "NO_OAUTH_TOKEN",
        accountId: parsed.accountId || "default",
        email: parsed.email || "",
        subscriptionType: parsed.subscriptionType || "",
        fetchedAt: Date.now(),
      };
    }
    if (parsed.ok && parsed.raw) {
      return normalizeAccountQuotaPayload(parsed.raw, {
        fetchedAt: Date.now(),
        accountId: parsed.accountId,
        email: parsed.email,
        subscriptionType: parsed.subscriptionType,
        rateLimitTier: parsed.rateLimitTier,
      });
    }
    return parsed;
  }

  async function getAccountQuota({ force = false } = {}) {
    const now = Date.now();
    if (!(await isVmRunning())) {
      if (quotaCache) return { ...quotaCache, cached: true, stale: true, offline: true };
      return { ok: false, offline: true, error: "主机未就绪" };
    }

    // Respect active 429 backoff window
    if (quotaRateLimitUntil > now) {
      const retryAfterSec = Math.ceil((quotaRateLimitUntil - now) / 1000);
      if (quotaCache) return { ...quotaCache, cached: true, stale: true, rateLimited: true, retryAfterSec };
      return { ok: false, rateLimited: true, retryAfterSec, error: `额度接口限流保护中，请 ${retryAfterSec} 秒后再试` };
    }

    // Serve fresh cache within TTL (or enforce minimum 15s cooldown even on manual force refresh)
    const age = now - quotaCachedAt;
    if (quotaCache && (!force ? age < QUOTA_CACHE_TTL_MS : age < QUOTA_MIN_FORCE_INTERVAL_MS)) {
      return { ...quotaCache, cached: true, throttled: force && age < QUOTA_MIN_FORCE_INTERVAL_MS };
    }

    if (!quotaInFlight) {
      quotaInFlight = fetchAccountQuotaFromVps()
        .then((res) => {
          const ts = Date.now();
          if (res && res.ok) {
            quotaCache = res;
            quotaCachedAt = ts;
            if (typeof onQuotaUpdated === "function") {
              try {
                onQuotaUpdated(res);
              } catch {}
            }
            return { ...res, cached: false };
          }
          if (res && res.httpStatus === 429) {
            const waitSec = Math.max(60, Math.min(600, Number(res.retryAfter) || 300));
            quotaRateLimitUntil = ts + waitSec * 1000;
            if (quotaCache) {
              return { ...quotaCache, cached: true, stale: true, rateLimited: true, retryAfterSec: waitSec };
            }
            return { ok: false, rateLimited: true, retryAfterSec: waitSec, error: `官方额度接口触发限流 (429)，已自动退避 ${waitSec} 秒` };
          }
          if (res && res.httpStatus === 401) {
            return {
              ok: false,
              tokenExpired: true,
              accountId: res.accountId || "default",
              email: res.email || "",
              error: "OAuth 访问令牌已过期：在 Claude Code 终端发一条消息即可自动刷新令牌，或重新登录账号",
            };
          }
          if (quotaCache) {
            return { ...quotaCache, cached: true, stale: true, lastError: res?.error || "刷新失败" };
          }
          return { ok: false, error: res?.error || "获取官方额度失败" };
        })
        .finally(() => {
          quotaInFlight = null;
        });
    }
    return quotaInFlight;
  }

  return {
    runDoctor,
    runDoctorFix,
    listMcpServers,
    addMcpServer,
    removeMcpServer,
    getUsageSummary,
    getAccountQuota,
    invalidateQuotaCache,
  };
}
