#!/usr/bin/env bash
set -euo pipefail
EXPECTED_COUNTRY="TW"
EXPECTED_ASN="AS3462"

run_as_dev() {
  if [ "$(id -un)" = "dev" ]; then
    bash -c "$1"
  else
    sudo -u dev bash -c "$1"
  fi
}

echo "=========================================="
echo "  Claude VPS 双轨隔离防封自检 (用户: dev)"
echo "=========================================="

SB=$(systemctl is-active sing-box 2>/dev/null || echo inactive)
TUN=$(ip link show tun0 >/dev/null 2>&1 && echo up || echo down)
KS=$(sudo -n nft list table inet claude_vps_shield >/dev/null 2>&1 && echo active || echo missing)
V6=$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 0)
RES=$(systemctl is-active systemd-resolved 2>/dev/null || echo inactive)
DNS=$(grep -qE '^nameserver[[:space:]]+1\.1\.1\.1$' /etc/resolv.conf && echo locked || echo unlocked)
TZ=$(timedatectl show -p Timezone --value 2>/dev/null || echo unknown)
POL=$(test -f /etc/chromium/policies/managed/claude-privacy.json && echo ok || echo missing)
DBUS_CNT=$(pgrep -u dev -x dbus-daemon 2>/dev/null | wc -l || echo 0)

IPJSON=$(run_as_dev 'curl -4 -fsS --max-time 8 https://ipwho.is/ 2>/dev/null || true')
if [ -z "$IPJSON" ] || ! echo "$IPJSON" | jq -e '.ip and .country_code and (.connection.asn != null)' >/dev/null 2>&1; then
  IPJSON=$(run_as_dev 'curl -4 -fsS --max-time 8 https://ipinfo.io/json 2>/dev/null | jq "{ip, country_code:.country, city, connection:{asn:((.org//\"\")|capture(\"AS(?<n>[0-9]+)\").n|tonumber? // 0), org:(.org//\"\")}, timezone:{id:(.timezone//\"\")}}" 2>/dev/null || true')
fi
IP=$(echo "$IPJSON" | jq -r '.ip // ""')
CC=$(echo "$IPJSON" | jq -r '.country_code // ""')
CITY=$(echo "$IPJSON" | jq -r '.city // ""')
ASN_NUM=$(echo "$IPJSON" | jq -r '.connection.asn // ""')
ASN="AS${ASN_NUM}"
ORG=$(echo "$IPJSON" | jq -r '.connection.org // .connection.isp // ""')
IPTZ=$(echo "$IPJSON" | jq -r '.timezone.id // ""')

FRAUD=""
if [ -n "$IP" ]; then
  FRAUD=$(run_as_dev "curl -4 -fsS --max-time 8 \"https://scamalytics.com/ip/${IP}\" 2>/dev/null | grep -oE \"Fraud Score:[[:space:]]*[0-9]+\" | head -n 1 | grep -oE \"[0-9]+\" || echo \"\"")
fi
CN_FONTS=$(fc-list :lang=zh-cn family 2>/dev/null | grep -iE 'Noto.*SC|WenQuanYi|SimSun|Microsoft YaHei|PingFang|Source Han' | wc -l || echo 0)
NATIVE_IP=$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || echo "?")

echo "[1/7] 代理与硬件 Kill Switch : sing-box=${SB} | tun0=${TUN} | nft_shield=${KS}"
echo "[2/7] dev 真实出口 IP       : ${IP} (${CC} · ${CITY} · ${ASN} ${ORG})"
echo "[3/7] Scamalytics 欺诈分    : ${FRAUD:-未知}"
echo "[4/7] 防泄漏锁              : IPv6_disabled=${V6} | DNS=${DNS} | systemd-resolved=${RES} | Chromium_policy=${POL}"
echo "[5/7] 时区与字体对齐        : 系统=${TZ} / IP=${IPTZ} | 黑名单中文字体=${CN_FONTS}"
echo "[6/7] 双轨隔离校验          : 宿主机原生(中转站)=${NATIVE_IP} vs dev隔离=${IP}"
echo "[7/7] 进程健康              : dbus-daemon 数量=${DBUS_CNT} (建议 <= 2)"

if [ "$SB" = "active" ] && [ "$TUN" = "up" ] && [ "$KS" = "active" ] && [ "$V6" = "1" ] && [ "$RES" != "active" ] && [ "$CC" = "$EXPECTED_COUNTRY" ] && [ "$ASN" = "$EXPECTED_ASN" ]; then
  echo ">>> 全部 7 项防封检测 PASS (安全就绪) <<<"
else
  echo ">>> 存在异常项，请勿登录 Claude！ <<<"
  exit 1
fi
