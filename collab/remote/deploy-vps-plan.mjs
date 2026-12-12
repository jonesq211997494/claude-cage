// The two paths share only non-mutating functions. No sudo, seat status (which can
// create locks), temporary files, or service commands are sent in check mode.
const inspect = `
set -euo pipefail
umask 077

payload() { printf '%s' "\${data[$1]}" | base64 -d; }
digest() { sha256sum | cut -d ' ' -f 1; }
syntax() {
  case "\${kinds[$1]}" in
    bash) /bin/bash --noprofile --norc -n ;;
    python3) /usr/bin/python3 -I -B -c 'import sys; compile(sys.stdin.buffer.read(), sys.argv[1], "exec")' "\${targets[$1]}" ;;
    *) return 1 ;;
  esac
}

prevalidate() {
  local i actual
  for i in "\${!targets[@]}"; do
    actual=$(payload "$i" | digest) || return 1
    [[ $actual == "\${hashes[$i]}" ]] || return 1
    payload "$i" | syntax "$i" 2>/dev/null || return 1
  done
}

# lstat the directory chain. Never follow a link or read a special file as a script.
trusted_dir() {
  local dir=$1 mode
  while [[ $dir != / ]]; do
    [[ ! -L $dir && -d $dir && -x $dir ]] || return 1
    mode=$(stat -c %u:%a -- "$dir") || return 1
    [[ $mode =~ ^0:[0-7]?[0-7][0145][0145]$ ]] || return 1
    dir=\${dir%/*}; dir=\${dir:-/}
  done
}

inspect_file() {
  local i=$1 dst=\${targets[$1]} meta
  current=unsafe; validation=unknown
  trusted_dir "\${dst%/*}" || return 0
  [[ ! -L $dst ]] || return 0
  if [[ ! -e $dst ]]; then current=missing; return 0; fi
  [[ -f $dst && -r $dst ]] || return 0
  meta=$(stat -c %u:%g:%a:%h -- "$dst") || return 1
  current=$(digest < "$dst") || return 1
  if [[ $meta != 0:0:755:1 ]]; then validation=permissions
  elif ! syntax "$i" < "$dst" 2>/dev/null; then validation=invalid
  else validation=ok; fi
}
`;

const check = `
run() {
  local i current validation
  prevalidate || { printf '%s\\n' invalid-source; return 1; }
  for i in "\${!targets[@]}"; do
    inspect_file "$i"
    printf '%s %s %s\\n' "\${targets[$i]##*/}" "$current" "$validation"
  done
}
`;

// Upgrade, not machine provisioning: do not rewrite an existing user's .bashrc,
// allowlist, tmpfiles policy or gate. Require an installed, trusted seat coordinator.
const guard = `
seat=/usr/local/libexec/claude-cage-seat
run_dir=/run/claude-cage
interactive_guard() {
  # Recognize the installed wrapper as data. Never source a user's startup script.
  awk '
    { sub(/^[[:space:]]+/, ""); sub(/[[:space:]]+$/, "") }
    /^# === CLAUDE_SINGLE_CLIENT_GUARD ===$/ { markers++; marker=NR }
    /^claude[[:space:]]*\\(\\)[[:space:]]*\\{/ { defs++; start=NR; next }
    start && NR==start+1 && $0=="[ -r /home/dev/.local/state/claude-cage/active-account.env ] && . /home/dev/.local/state/claude-cage/active-account.env" { env=1 }
    start && NR==start+2 && $0=="if [ -x /usr/local/libexec/claude-cage-seat ]; then" { gate=1 }
    start && NR==start+3 && $0=="/usr/local/libexec/claude-cage-seat run-interactive -- /home/dev/.local/bin/claude \\"$@\\"" { call=1 }
    start && NR==start+4 && $0=="return $?" { ret=1 }
    start && NR==start+5 && $0=="fi" { done=1 }
    NF { last=$0 }
    END { exit !(markers==1 && marker<start && defs==1 && env && gate && call && ret && done && last=="}") }
  '
}
policy() {
  local dir gate=/usr/local/bin/claude-preflight-gate.sh
  local allow=/etc/claude-cage/collab-projects.json rule=/etc/tmpfiles.d/claude-cage.conf
  for dir in /usr/local/bin /usr/local/libexec /etc/claude-cage /etc/tmpfiles.d /run /var/backups; do
    trusted_dir "$dir" || return 1
  done
  [[ $(id -un) == dev && ! -L $run_dir && -d $run_dir && $(stat -c %U:%G:%a "$run_dir") == dev:dev:700 ]] || return 1
  [[ ! -L $seat && -f $seat && -x $seat && $(stat -c %u:%g:%a:%h "$seat") == 0:0:755:1 ]] || return 1
  [[ ! -L $gate && -f $gate && -x $gate && $(stat -c %u:%a "$gate") =~ ^0:[0-7][0145][0145]$ ]] || return 1
  [[ ! -L $allow && -f $allow && -r $allow && $(stat -c %u:%a "$allow") =~ ^0:[0-7][0145][0145]$ ]] || return 1
  [[ ! -L $rule && -f $rule && $(stat -c %u:%g:%a "$rule") == 0:0:644 ]] || return 1
  grep -Fxq 'd /run/claude-cage 0700 dev dev -' "$rule" || return 1
  [[ ! -L /home/dev/.bashrc && -f /home/dev/.bashrc ]] || return 1
  /bin/bash --noprofile --norc -n /home/dev/.bashrc 2>/dev/null && interactive_guard < /home/dev/.bashrc || return 1
}

idle() {
  [[ ! -e /run/claude-cage-network-maintenance && ! -L /run/claude-cage-network-maintenance ]] || return 1
  [[ ! -e $run_dir/local-vm-active && ! -L $run_dir/local-vm-active ]] || return 1
  /usr/bin/timeout 5 /usr/bin/python3 -I -B "$seat" status 2>/dev/null | /usr/bin/python3 -I -B -c '
import json, sys
s = json.load(sys.stdin)
flags = "anyBusy collabBusy ptyClaudeBusy desktopRunning desktopStarting strayClaudeRunning localVmActive".split()
idle = isinstance(s, dict) and all(s.get(k) is False for k in flags)
idle = idle and s.get("ok", True) is True and not any(s.get(k) for k in ("error", "unknown", "resultUnknown"))
idle = idle and all(s.get(k, []) == [] for k in ("desktopPids", "claudeCliPids"))
sys.exit(0 if idle else 1)
' 2>/dev/null
}

lock_seat() {
  local lock=$run_dir/transition.lock
  [[ ! -L $lock && ( ! -e $lock || ( -f $lock && -O $lock ) ) ]] || return 1
  exec 9>>"$lock" || return 1
  flock -n 9 || return 1
  idle
}
`;

// Only the staged files and the retained backup directory are created with sudo.
// The dev shell holds transition.lock throughout staging, replacement and rollback.
const disk = `
make_backup() {
  backup=$(sudo -n mktemp -d /var/backups/claude-cage.XXXXXXXXXX)
  [[ $backup =~ ^/var/backups/claude-cage\\.[a-zA-Z0-9]{10}$ ]]
  printf 'backup=%s\\n' "$backup"
}

stage() {
  local i=$1 dst=\${targets[$1]} saved tmp
  saved=$backup/\${dst##*/}
  if [[ \${before[$i]} != missing ]]; then
    sudo -n cp -a -- "$dst" "$saved"
    [[ $(sudo -n sha256sum -- "$saved" | cut -d ' ' -f 1) == "\${before[$i]}" ]]
  fi
  printf '%s %s %s\\n' "\${before[$i]}" "\${hashes[$i]}" "$dst" | sudo -n tee -a -- "$backup/manifest" >/dev/null
  tmp=$(sudo -n mktemp -- "\${dst%/*}/.cage.XXXXXXXXXX")
  staged[$i]=$tmp
  payload "$i" | sudo -n tee -- "$tmp" >/dev/null
  sudo -n chown root:root -- "$tmp"
  sudo -n chmod 0755 -- "$tmp"
  [[ $(stat -c %u:%g:%a:%h "$tmp") == 0:0:755:1 && $(digest < "$tmp") == "\${hashes[$i]}" ]]
  syntax "$i" < "$tmp" 2>/dev/null
  inode[$i]=$(stat -c %d:%i -- "$tmp")
}

publish() {
  local i=$1 dst=\${targets[$1]}
  inspect_file "$i"
  [[ $current == "\${before[$i]}" && $validation == "\${prior[$i]}" ]]
  pending+=("$i")
  sudo -n mv -fT -- "\${staged[$i]}" "$dst"
}

verify() {
  local i=$1
  inspect_file "$i" && [[ $current == "\${hashes[$i]}" && $validation == ok ]]
}

still_published() {
  local i=$1 dst=\${targets[$1]}
  verify "$i" && [[ -f $dst && ! -L $dst && $(stat -c %d:%i -- "$dst") == "\${inode[$i]}" ]]
}

restore() {
  local i=$1 dst=\${targets[$1]} saved tmp
  # A failed rename leaves the stage in place. Check content as well as identity.
  if [[ -e \${staged[$i]} ]]; then return 0; fi
  still_published "$i" || return 1
  if [[ \${before[$i]} == missing ]]; then
    sudo -n rm -- "$dst" || return 1
  else
    saved=$backup/\${dst##*/}
    tmp=$(sudo -n mktemp -- "\${dst%/*}/.cage.XXXXXXXXXX") || return 1
    staged[$i]=$tmp
    sudo -n cp -a -- "$saved" "$tmp" || return 1
    [[ $(digest < "$tmp") == "\${before[$i]}" ]] || return 1
    still_published "$i" || return 1
    sudo -n mv -fT -- "$tmp" "$dst" || return 1
  fi
  inspect_file "$i" && [[ $current == "\${before[$i]}" && $validation == "\${prior[$i]}" ]]
}

remove_stages() {
  local tmp
  for tmp in "\${staged[@]}"; do
    if [[ -e $tmp ]]; then sudo -n rm -- "$tmp" || return 1; fi
  done
}
`;

// Kept independent of the filesystem primitives so offline tests can inject failures.
export const transaction = `
declare -a changed=() before=() prior=() staged=() inode=() pending=()
committed=no
finish() {
  local rc=$? j failed=no
  trap - EXIT
  trap '' HUP INT TERM
  set +e
  if [[ $committed != yes && \${#pending[@]} -gt 0 ]]; then
    for ((j=\${#pending[@]}-1; j>=0; j--)); do
      restore "\${pending[$j]}" || failed=yes
    done
    if [[ $failed == yes ]]; then printf '%s\\n' rollback-failed; else printf '%s\\n' rolled-back; fi
    rc=1
  fi
  remove_stages || rc=1
  exit "$rc"
}

run() {
  local i
  prevalidate || { printf '%s\\n' invalid-source; return 1; }
  policy || { printf '%s\\n' policy-check-failed; return 1; }
  lock_seat || { printf '%s\\n' busy-or-unknown; return 1; }
  for i in "\${!targets[@]}"; do
    inspect_file "$i"
    [[ $current != unsafe && $validation != permissions ]] || { printf '%s\\n' policy-check-failed; return 1; }
    before[$i]=$current; prior[$i]=$validation
    if [[ $current != "\${hashes[$i]}" || $validation != ok ]]; then changed+=("$i"); fi
  done
  if (( ! \${#changed[@]} )); then printf '%s\\n' unchanged; return 0; fi
  trap finish EXIT
  trap 'exit 1' HUP INT TERM
  make_backup
  for i in "\${changed[@]}"; do stage "$i"; done
  policy || { printf '%s\\n' policy-check-failed; return 1; }
  idle || { printf '%s\\n' busy-or-unknown; return 1; }
  for i in "\${changed[@]}"; do publish "$i"; done
  for i in "\${!targets[@]}"; do verify "$i"; done
  policy || { printf '%s\\n' policy-check-failed; return 1; }
  idle || { printf '%s\\n' busy-or-unknown; return 1; }
  committed=yes
  printf '%s\\n' updated
}
`;

export function buildRemoteScript(files, mode = 'check') {
  if (!['check', 'apply'].includes(mode)) throw new Error('Unknown deployment mode');
  const array = (key, field, pattern) => {
    const values = files.map(f => {
      if (!pattern.test(f[field])) throw new Error('Invalid deployment input');
      return `'${f[field]}'`;
    });
    return `${key}=(${values.join(' ')})\n`;
  };
  return inspect + array('targets', 'path', /^\/usr\/local\/(?:libexec|bin)\/[a-z0-9][a-z0-9.-]*$/) +
    array('hashes', 'sha256', /^[0-9a-f]{64}$/) + array('kinds', 'kind', /^(?:bash|python3)$/) +
    array('data', 'data', /^[a-zA-Z0-9+/]+=*$/) + (mode === 'check' ? check : guard + disk + transaction) +
    '\nrun </dev/null\n';
}
