"""Browser tunnel's private stdin/stdout. Only paste on the existing :21 display; never start an app."""
import json
import os
import subprocess
import sys
import time

ENV = dict(os.environ, DISPLAY=':21')


def paste(text, submit):
    if (not isinstance(text, str) or not text or '\0' in text or
            len(text.encode('utf-8')) > 65536 or not isinstance(submit, bool)):
        raise ValueError('invalid paste')
    if not os.path.exists('/tmp/.X11-unix/X21'):
        raise ValueError('no display')
    # xclip takes ownership before its parent exits. Do not give its selection-owner child
    # any handle to SSH stdin/stdout; it must serve the clipboard after the request returns.
    subprocess.run(['xclip', '-selection', 'clipboard', '-in'], input=text.encode('utf-8'),
                   env=ENV, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2, check=True)
    def key(chord):
        subprocess.run(['xdotool', 'key', '--clearmodifiers', chord], env=ENV, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2, check=True)
    key('ctrl+v')
    if submit:
        time.sleep(.12)
        key('Return')


print('{"ready":1}', flush=True)
for line in sys.stdin.buffer:
    msg = json.loads(line)
    try:
        paste(msg['text'], msg['submit'])
        ok = True
    except (KeyError, ValueError, OSError, subprocess.SubprocessError):
        ok = False
    print(json.dumps({'id': msg['id'], 'ok': ok}), flush=True)
