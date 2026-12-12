"""Cage file pane: fixed read operations over the authenticated SSH stdio stream."""
import json
import os
import stat
import subprocess
import sys

EXCLUDE = {'.git', 'node_modules', '__pycache__', '$RECYCLE.BIN', 'System Volume Information'}


def request(op, path):
    if op == 'mount':
        r = subprocess.run(['/usr/local/bin/claude-win-mount.sh', 'status'], capture_output=True, timeout=4)
        return {'mounted': r.returncode == 0 and r.stdout.strip() == b'MOUNTED'}
    if not isinstance(path, str) or not os.path.isabs(path) or '\0' in path:
        raise ValueError('需要绝对路径')
    if op == 'file':
        if not os.path.isfile(path):
            raise ValueError('文件不存在或不是普通文件')
        with open(path, 'rb') as f:
            size = os.fstat(f.fileno()).st_size
            raw = f.read(131072)
        return {'path': path, 'size': size, 'truncated': size > len(raw), 'content': raw.decode('utf-8', 'replace')}
    if op != 'list':
        raise ValueError('未知的只读操作')
    entries = []
    with os.scandir(path) as scan:
        ordered = sorted((e for e in scan if e.name not in EXCLUDE), key=lambda e: (not e.is_dir(), e.name.lower()))
        for entry in ordered[:200]:
            is_dir = entry.is_dir()
            try:
                size = 0 if is_dir else entry.stat().st_size
            except OSError:
                size = 0
            entries.append({'name': entry.name, 'path': entry.path, 'isDir': is_dir, 'size': size})
    # One git invocation, rather than rev-parse followed by status. Don't refresh the index on disk.
    branch, changes = '', []
    try:
        r = subprocess.run(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', path, 'status', '--short', '--branch'],
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=3)
        if r.returncode == 0:
            lines = r.stdout.decode('utf-8', 'replace').splitlines()
            if lines and lines[0].startswith('## '):
                label = lines.pop(0)[3:].split('...')[0]
                branch = 'HEAD' if label.startswith('HEAD (') else label.removeprefix('No commits yet on ').removeprefix('Initial commit on ')
            changes = lines[:80]
    except (OSError, subprocess.TimeoutExpired):
        pass
    return {'dir': path, 'entries': entries, 'gitBranch': branch, 'gitStatus': changes}


for line in sys.stdin.buffer:
    req = json.loads(line)
    try:
        data = request(req['op'], req.get('path'))
    except (OSError, ValueError, subprocess.SubprocessError) as err:
        data = {'error': str(err), 'entries': [], 'gitStatus': [], 'gitBranch': ''}
    print(json.dumps({'id': req['id'], 'data': data}, separators=(',', ':')), flush=True)
