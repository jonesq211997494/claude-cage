#!/usr/bin/env bash
set -euo pipefail
ACTION="${1:-start}"
W="${2:-1280}"
H="${3:-800}"
DPR="${4:-1.25}"
URL="${5:-about:blank}"
DISP=":21"
PORT="5921"
PROFILE_DIR="/home/dev/.config/chromium-cage"

setup_dbus_env() {
  export DISPLAY="${DISP}"
  export LANG=zh_TW.UTF-8
  export LANGUAGE=zh_TW:zh:en_US
  export LC_ALL=zh_TW.UTF-8
  export GTK_USE_PORTAL=1
  export XDG_RUNTIME_DIR="/run/user/$(id -u)"
  if [ -S "${XDG_RUNTIME_DIR}/bus" ]; then
    export DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR}/bus"
  fi
}

stop_all() {
  pkill -TERM -u dev -f "chromium.*chromium-cage" 2>/dev/null || true
  sleep 0.5
  pkill -TERM -u dev -f "openbox.*claude-browser-rc.xml" 2>/dev/null || true
  pkill -TERM -u dev -f "Xtigervnc ${DISP}" 2>/dev/null || true
  rm -f "/tmp/.X21-lock" "/tmp/.X11-unix/X21" 2>/dev/null || true
}

start_browser() {
  local w="$1" h="$2" dpr="$3" url="$4"
  if [ ! -x /usr/local/bin/claude-preflight-gate.sh ] || ! /usr/local/bin/claude-preflight-gate.sh; then
    stop_all
    echo "ERROR: Track 1 preflight gate failed or missing, stopped Browser" >&2
    exit 1
  fi
  if systemctl is-active --quiet sing-box \
    && ip -o link show dev tun0 2>/dev/null | grep -q "UP" \
    && ip -4 rule show | grep -q "uidrange 1000-1000 lookup 100" \
    && ip -4 route show table 100 | grep -q "default dev tun0" \
    && sudo -n nft list table inet claude_vps_shield 2>/dev/null | grep -q "skuid" \
    && [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 0)" = "1" ] \
    && grep -qE '^nameserver[[:space:]]+1\.1\.1\.1$' /etc/resolv.conf \
    && pgrep -u dev -f "Xtigervnc ${DISP}" >/dev/null 2>&1 \
    && ss -ltnH "sport = :${PORT}" | grep -E '(^|[[:space:]])127\.0\.0\.1:'"${PORT}"'([[:space:]]|$)' >/dev/null \
    && pgrep -u dev -f "openbox.*claude-browser-rc.xml" >/dev/null 2>&1 \
    && pgrep -u dev -f "chromium.*chromium-cage" >/dev/null 2>&1; then
    DISPLAY="${DISP}" xrandr --fb "${w}x${h}" 2>/dev/null || true
    echo "ALREADY_RUNNING ${w}x${h}@${dpr}"
    return 0
  fi

  if ! pgrep -u dev -f "Xtigervnc ${DISP}" >/dev/null 2>&1; then
    rm -f "/tmp/.X21-lock" "/tmp/.X11-unix/X21" 2>/dev/null || true
    nohup Xtigervnc "${DISP}" -geometry "${w}x${h}" -depth 24 -rfbport "${PORT}" \
      -localhost yes -SecurityTypes None -FrameRate 45 -CompareFB 2 -AlwaysShared \
      >/tmp/claude-browser-vnc.log 2>&1 </dev/null &
    for _ in $(seq 1 25); do
      ss -ltnH "sport = :${PORT}" | grep -E '(^|[[:space:]])127\.0\.0\.1:'"${PORT}"'([[:space:]]|$)' >/dev/null && break
      sleep 0.2
    done
  fi

  setup_dbus_env

  if ! pgrep -u dev -f "openbox.*claude-browser-rc.xml" >/dev/null 2>&1; then
    if [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
      nohup openbox --config-file /home/dev/.config/openbox/claude-browser-rc.xml \
        >/tmp/claude-browser-ob.log 2>&1 </dev/null &
    else
      nohup dbus-run-session -- openbox --config-file /home/dev/.config/openbox/claude-browser-rc.xml \
        >/tmp/claude-browser-ob.log 2>&1 </dev/null &
    fi
    sleep 0.5
  fi

  if ! pgrep -u dev -f "chromium.*chromium-cage" >/dev/null 2>&1; then
    mkdir -p "${PROFILE_DIR}"
    if [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
      nohup /usr/bin/chromium \
        --user-data-dir="${PROFILE_DIR}" \
        --force-device-scale-factor="${dpr}" \
        --lang=zh-TW \
        --accept-lang="zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7" \
        --disable-gpu --disable-gpu-compositing --disable-gpu-sandbox \
        --num-raster-threads=2 \
        --password-store=basic \
        --no-first-run --no-default-browser-check --start-maximized \
        "${url}" \
        >/tmp/claude-browser-app.log 2>&1 </dev/null &
    else
      nohup dbus-launch --exit-with-session /usr/bin/chromium \
        --user-data-dir="${PROFILE_DIR}" \
        --force-device-scale-factor="${dpr}" \
        --lang=zh-TW \
        --accept-lang="zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7" \
        --disable-gpu --disable-gpu-compositing --disable-gpu-sandbox \
        --num-raster-threads=2 \
        --password-store=basic \
        --no-first-run --no-default-browser-check --start-maximized \
        "${url}" \
        >/tmp/claude-browser-app.log 2>&1 </dev/null &
    fi
  fi
  echo "STARTED ${w}x${h}@${dpr}"
}

case "$ACTION" in
  stop)
    stop_all
    echo "STOPPED"
    ;;
  resize)
    export DISPLAY="${DISP}"
    if pgrep -u dev -f "Xtigervnc ${DISP}" >/dev/null 2>&1; then
      xrandr --fb "${W}x${H}" 2>/dev/null || true
    fi
    echo "RESIZED ${W}x${H}"
    ;;
  open-url)
    TARGET="${2:-https://whoer.net}"
    setup_dbus_env
    if [ ! -x /usr/local/bin/claude-preflight-gate.sh ] || ! /usr/local/bin/claude-preflight-gate.sh; then
      stop_all
      echo "ERROR: Browser preflight failed or missing" >&2
      exit 1
    fi
    if ! pgrep -u dev -f "Xtigervnc ${DISP}" >/dev/null 2>&1 || ! pgrep -u dev -f "chromium.*chromium-cage" >/dev/null 2>&1; then
      start_browser 1280 800 1.25 "${TARGET}"
    else
      nohup /usr/bin/chromium --user-data-dir="${PROFILE_DIR}" "${TARGET}" >/dev/null 2>&1 </dev/null &
    fi
    echo "OPENED ${TARGET}"
    ;;
  start)
    start_browser "${W}" "${H}" "${DPR}" "${URL}"
    ;;
esac
