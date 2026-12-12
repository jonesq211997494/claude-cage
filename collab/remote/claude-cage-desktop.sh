#!/usr/bin/env bash
set -euo pipefail
ACTION="${1:-start}"
W="${2:-1280}"
H="${3:-800}"
DPR="${4:-1.25}"
DISP=":20"
PORT="5920"

LOCK_DIR="/run/claude-cage"
TRANSITION_LOCK="${LOCK_DIR}/transition.lock"
COLLAB_LOCK="${LOCK_DIR}/collab.lock"
PTY_CLAUDE_LOCK="${LOCK_DIR}/pty-claude.lock"
DESKTOP_STARTING_LOCK="${LOCK_DIR}/desktop-starting.lock"
LOCAL_VM_FLAG="${LOCK_DIR}/local-vm-active"

stop_all() {
  pkill -TERM -u dev -x claude-desktop 2>/dev/null || true
  pkill -TERM -u dev -x cowork-linux-he 2>/dev/null || true
  sleep 0.5
  pkill -TERM -u dev -f "openbox.*claude-cage-rc.xml" 2>/dev/null || true
  pkill -TERM -u dev -f "Xtigervnc ${DISP}" 2>/dev/null || true
  rm -f "/tmp/.X20-lock" "/tmp/.X11-unix/X20" 2>/dev/null || true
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
  start)
    mkdir -p "${LOCK_DIR}"
    chmod 700 "${LOCK_DIR}" 2>/dev/null || true

    # Coordinate under transition.lock before doing anything: NEVER kill an active collab turn.
    exec 9>"${TRANSITION_LOCK}"
    if ! flock -w 10 9; then
      echo "ERROR: 会话状态正在切换，请稍后重试" >&2
      exit 1
    fi
    if [ -e "${LOCAL_VM_FLAG}" ]; then
      echo "ERROR: 本地 VM 正在运行，禁止并发启动云端 Claude Desktop" >&2
      exit 1
    fi
    if [ -e "${COLLAB_LOCK}" ] && ! flock -n "${COLLAB_LOCK}" true 2>/dev/null; then
      echo "ERROR: Cage Collab 正在执行协同任务，拒绝启动桌面（不会终止正在进行的协同任务）" >&2
      exit 1
    fi
    if [ -e "${PTY_CLAUDE_LOCK}" ] && ! flock -w 2 "${PTY_CLAUDE_LOCK}" true 2>/dev/null; then
      echo "ERROR: 检测到 Claude CLI 正在运行，请先关闭终端 Claude 后再启动桌面" >&2
      exit 1
    fi
    exec 8>"${DESKTOP_STARTING_LOCK}"
    if ! flock -n 8; then
      echo "ERROR: Claude Desktop 正在启动中，请稍候" >&2
      exit 1
    fi
    # Release transition.lock while keeping desktop-starting.lock (fd 8) until Desktop is live
    flock -u 9
    exec 9>&-

    for _ in $(seq 1 30); do
      if systemctl is-active --quiet sing-box && ip -o link show dev tun0 2>/dev/null | grep -q "UP"; then
        break
      fi
      sleep 0.5
    done
    if ! systemctl is-active --quiet sing-box || ! ip -o link show dev tun0 2>/dev/null | grep -q "UP"; then
      stop_all
      echo "ERROR: sing-box or tun0 not up, refusing to launch Claude Desktop" >&2
      exit 1
    fi

    if [ ! -x /usr/local/bin/claude-preflight-gate.sh ] || ! /usr/local/bin/claude-preflight-gate.sh 8>&-; then
      stop_all
      echo "ERROR: Track 1 preflight gate failed or missing, stopped Desktop" >&2
      exit 1
    fi

    # Double-check collab is not active; never kill a collab turn.
    if [ -e "${COLLAB_LOCK}" ] && ! flock -n "${COLLAB_LOCK}" true 2>/dev/null; then
      echo "ERROR: Cage Collab 正在执行协同任务，拒绝启动桌面" >&2
      exit 1
    fi

    # Fast path: already running + full Track 1 kernel/DNS/IPv6 shield intact -> return immediately
    if pgrep -u dev -f "Xtigervnc ${DISP}" >/dev/null 2>&1 \
      && ss -ltnH "sport = :${PORT}" | grep -E '(^|[[:space:]])127\.0\.0\.1:'"${PORT}"'([[:space:]]|$)' >/dev/null \
      && pgrep -u dev -f "openbox.*claude-cage-rc.xml" >/dev/null 2>&1 \
      && pgrep -u dev -x claude-desktop >/dev/null 2>&1 \
      && ip -4 rule show | grep -q "uidrange 1000-1000 lookup 100" \
      && ip -4 route show table 100 | grep -q "default dev tun0" \
      && sudo -n nft list table inet claude_vps_shield 2>/dev/null | grep -q "skuid" \
      && [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 0)" = "1" ] \
      && grep -qE '^nameserver[[:space:]]+1\.1\.1\.1$' /etc/resolv.conf; then
      echo "ALREADY_RUNNING ${W}x${H}@${DPR}"
      exit 0
    fi

    if ! pgrep -u dev -f "Xtigervnc ${DISP}" >/dev/null 2>&1; then
      rm -f "/tmp/.X20-lock" "/tmp/.X11-unix/X20" 2>/dev/null || true
      nohup Xtigervnc "${DISP}" -geometry "${W}x${H}" -depth 24 -rfbport "${PORT}" \
        -localhost yes -SecurityTypes None -FrameRate 45 -CompareFB 2 -AlwaysShared \
        >/tmp/claude-cage-vnc.log 2>&1 </dev/null 8>&- &
      for _ in $(seq 1 25); do
        ss -ltnH "sport = :${PORT}" | grep -E '(^|[[:space:]])127\.0\.0\.1:'"${PORT}"'([[:space:]]|$)' >/dev/null && break
        sleep 0.2
      done
    fi

    export DISPLAY="${DISP}"
    export LANG=zh_TW.UTF-8
    export LANGUAGE=zh_TW:zh:en_US
    export LC_ALL=zh_TW.UTF-8
    export GTK_USE_PORTAL=1
    export XDG_RUNTIME_DIR="/run/user/$(id -u)"
    if [ -S "${XDG_RUNTIME_DIR}/bus" ]; then
      export DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR}/bus"
    fi

    if ! pgrep -u dev -f "openbox.*claude-cage-rc.xml" >/dev/null 2>&1; then
      if [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
        nohup openbox --config-file /home/dev/.config/openbox/claude-cage-rc.xml \
          >/tmp/claude-cage-ob.log 2>&1 </dev/null 8>&- &
      else
        nohup dbus-run-session -- openbox --config-file /home/dev/.config/openbox/claude-cage-rc.xml \
          >/tmp/claude-cage-ob.log 2>&1 </dev/null 8>&- &
      fi
      sleep 0.5
    fi

    if ! pgrep -u dev -x claude-desktop >/dev/null 2>&1; then
      if [ ! -x /usr/bin/claude-desktop ]; then
        echo "ERROR: /usr/bin/claude-desktop not installed yet" >&2
        exit 1
      fi
      # Close fd 8 in the long-lived daemon child so desktop-starting.lock releases once startup finishes.
      # Reuse systemd user D-Bus session to avoid leaking orphan dbus-daemon/xdg-desktop-portal processes.
      if [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
        nohup /usr/bin/claude-desktop \
          --force-device-scale-factor="${DPR}" \
          --lang=zh-TW \
          --disable-gpu --disable-gpu-compositing --disable-gpu-sandbox \
          --password-store=basic \
          >/tmp/claude-cage-desktop.log 2>&1 </dev/null 8>&- &
      else
        nohup dbus-launch --exit-with-session /usr/bin/claude-desktop \
          --force-device-scale-factor="${DPR}" \
          --lang=zh-TW \
          --disable-gpu --disable-gpu-compositing --disable-gpu-sandbox \
          --password-store=basic \
          >/tmp/claude-cage-desktop.log 2>&1 </dev/null 8>&- &
      fi
      for _ in $(seq 1 25); do
        pgrep -u dev -x claude-desktop >/dev/null 2>&1 && break
        sleep 0.2
      done
    fi
    echo "STARTED ${W}x${H}@${DPR}"
    ;;
esac
