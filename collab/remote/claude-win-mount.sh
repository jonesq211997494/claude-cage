#!/usr/bin/env bash
set -euo pipefail
ACTION="${1:-status}"
DAV_USER="${2:-cage}"
DAV_PASS="${3:-}"
MNT_DIR="/home/dev/win-mount"

is_mount_healthy() {
  mountpoint -q "${MNT_DIR}" 2>/dev/null && timeout 3 ls "${MNT_DIR}" >/dev/null 2>&1
}

unmount_dir() {
  # Clear both active mounts and stale "Transport endpoint is not connected" FUSE mounts
  fusermount3 -uz "${MNT_DIR}" 2>/dev/null || umount -l "${MNT_DIR}" 2>/dev/null || true
  sleep 0.25
  pkill -TERM -u dev -f "rclone mount.*win-mount" 2>/dev/null || true
  sleep 0.2
}

case "$ACTION" in
  status)
    if is_mount_healthy; then
      echo "MOUNTED"
    else
      echo "UNMOUNTED"
    fi
    ;;
  refresh)
    if is_mount_healthy; then
      # SIGHUP tells rclone mount to flush its VFS directory cache in-place with zero FUSE unmount
      pkill -HUP -u dev -f "rclone mount.*win-mount" 2>/dev/null || true
      sleep 0.15
      timeout 3 ls "${MNT_DIR}" >/dev/null 2>&1 || true
      echo "REFRESHED"
    else
      echo "UNMOUNTED"
      exit 1
    fi
    ;;
  unmount)
    unmount_dir
    echo "UNMOUNTED"
    ;;
  mount)
    unmount_dir
    mkdir -p "${MNT_DIR}"
    OBSCURED="$(rclone obscure "${DAV_PASS}")"
    nohup rclone mount :webdav: "${MNT_DIR}" \
      --webdav-url "http://127.0.0.1:18925/" \
      --webdav-vendor other \
      --webdav-user "${DAV_USER}" \
      --webdav-pass "${OBSCURED}" \
      --vfs-cache-mode full \
      --vfs-cache-max-age 30m \
      --vfs-cache-max-size 2G \
      --dir-cache-time 15s \
      --attr-timeout 5s \
      --vfs-read-chunk-size 4M \
      --vfs-read-ahead 16M \
      --buffer-size 32M \
      --vfs-write-back 1s \
      --log-file /tmp/claude-win-mount.log \
      </dev/null >/dev/null 2>&1 &
    for _ in $(seq 1 24); do
      is_mount_healthy && break
      sleep 0.25
    done
    if is_mount_healthy; then
      echo "MOUNTED"
    else
      cat /tmp/claude-win-mount.log 2>/dev/null | tail -n 15 >&2 || true
      exit 1
    fi
    ;;
esac
