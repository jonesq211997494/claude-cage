#!/usr/bin/env python3
"""
cage-local-exec-mcp.py — Native MCP stdio server exposing the user's Windows host compute
(NVIDIA GPU, Conda/Python, Node, MATLAB, local scripts) to Claude Code running inside
the isolated Tokyo VPS via Claude Cage's loopback reverse SSH tunnel (127.0.0.1:18928).

Security invariants:
- Pure loopback HTTP (127.0.0.1) with ProxyHandler({}) so external traffic is impossible.
- Reads per-boot ephemeral Bearer token from 0600 RAM file /run/claude-cage/local-exec.env.
- Directory allowlist, read-only enforcement, and destructive command blocklist are strictly
  enforced on the Windows host side (win-local-exec.mjs).
"""
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

ENV_FILE = "/run/claude-cage/local-exec.env"
DEFAULT_PORT = 18928
SUPPORTED_PROTOCOL_VERSIONS = {"2024-11-05", "2025-03-26", "2025-06-18"}

SERVER_INSTRUCTIONS = (
    "You have access to the user's local Windows PC compute via the `win-local-exec` MCP server "
    "(loopback reverse SSH tunnel managed by Claude Cage). "
    "Use these tools whenever code lives inside `/home/dev/win-mount/<project>` and benefits from "
    "local NVIDIA GPU / CUDA, local Conda/Python/PyTorch/MATLAB runtimes, or native Windows execution. "
    "Call `local_env_info` first if you need to discover the GPU, Conda environment paths, or authorized directories. "
    "Use `local_exec` for synchronous commands (<= 600s) and `local_start_job` + `local_job_status` for long experiments."
)

TOOLS = [
    {
        "name": "local_env_info",
        "description": (
            "Inspect the user's local Windows PC compute environment: NVIDIA GPU/VRAM, CPU/RAM, "
            "Conda environments, Python, Node.js, MATLAB, and the list of authorized mounted directories "
            "(/home/dev/win-mount/* <-> Windows local paths)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "refresh": {
                    "type": "boolean",
                    "description": "Force a fresh hardware/environment probe instead of using the 60s cache."
                }
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "local_exec",
        "description": (
            "Execute a PowerShell command synchronously on the user's local Windows PC inside an authorized "
            "Cage-mounted project directory (UTF-8 output). Ideal for running GPU/PyTorch/CUDA scripts, "
            "local Python/Conda/Node/MATLAB code, benchmarks, or build/test suites on local files."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "PowerShell command to run on the Windows host (e.g. `python train.py --epochs 5` or `nvidia-smi`)."
                },
                "cwd": {
                    "type": "string",
                    "description": (
                        "Working directory: either a VPS mount path like `/home/dev/win-mount/myproj/sub` "
                        "or its Windows path like `E:\\myproj\\sub`. Omit to use the first writable mounted directory."
                    )
                },
                "timeout_sec": {
                    "type": "integer",
                    "minimum": 2,
                    "maximum": 600,
                    "description": "Timeout in seconds (default 120, max 600). For longer runs use `local_start_job`."
                }
            },
            "required": ["command"],
            "additionalProperties": False,
        },
    },
    {
        "name": "local_start_job",
        "description": (
            "Start a long-running background job on the user's local Windows PC (such as model training, "
            "heavy simulation, or a local server) inside an authorized mounted directory. Returns a `job_id` "
            "immediately; check output with `local_job_status` and stop with `local_kill_job`."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "command": {
                    "type": "string",
                    "description": "PowerShell command to launch in the background on Windows."
                },
                "cwd": {
                    "type": "string",
                    "description": "Working directory (`/home/dev/win-mount/...` or authorized Windows path)."
                },
                "timeout_sec": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 86400,
                    "description": "Optional auto-kill timeout in seconds (0 = unlimited, default 0)."
                }
            },
            "required": ["command"],
            "additionalProperties": False,
        },
    },
    {
        "name": "local_job_status",
        "description": (
            "Inspect status and live stdout/stderr logs of a specific Windows job (pass `job_id`), "
            "or list all running and recent Windows jobs (omit `job_id`)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "string",
                    "description": "Specific job ID returned by `local_start_job` or `local_exec`. Omit to list all jobs."
                },
                "tail_chars": {
                    "type": "integer",
                    "minimum": 1000,
                    "maximum": 262144,
                    "description": "Maximum trailing characters of stdout/stderr to return (default 16000)."
                }
            },
            "additionalProperties": False,
        },
    },
    {
        "name": "local_kill_job",
        "description": (
            "Terminate a running Windows job and its entire child process tree (`taskkill /T /F`), "
            "or stop all running Windows jobs when `kill_all` is true."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {
                    "type": "string",
                    "description": "Job ID to terminate."
                },
                "kill_all": {
                    "type": "boolean",
                    "description": "Set true to emergency-stop all running local Windows jobs."
                }
            },
            "additionalProperties": False,
        },
    },
]


def load_bridge_env():
    port = DEFAULT_PORT
    token = ""
    if os.path.isfile(ENV_FILE):
        try:
            with open(ENV_FILE, "r", encoding="utf-8") as f:
                for raw in f:
                    line = raw.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    k, v = line.split("=", 1)
                    k = k.strip()
                    v = v.strip().strip('"').strip("'")
                    if k == "CAGE_LOCAL_EXEC_PORT" and v.isdigit():
                        port = int(v)
                    elif k == "CAGE_LOCAL_EXEC_TOKEN":
                        token = v
        except OSError as e:
            return None, None, f"无法读取 {ENV_FILE}: {e}"
    if not token:
        return None, None, (
            "本机算力执行桥未连接或总开关已关闭（缺少 /run/claude-cage/local-exec.env）。"
            "请提醒用户在 Windows 端打开 Claude Cage →「文件直连与同步 → 本机算力执行桥」并开启开关。"
        )
    return port, token, ""


def bridge_http(method, path, payload=None, timeout=135):
    port, token, err = load_bridge_env()
    if err:
        return None, err
    url = f"http://127.0.0.1:{port}{path}"
    data = None
    headers = {"X-Cage-Exec-Token": token}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return json.loads(raw), ""
    except urllib.error.HTTPError as e:
        raw = ""
        try:
            raw = e.read().decode("utf-8", errors="replace")
            obj = json.loads(raw)
            return obj, obj.get("error") or f"HTTP {e.code}"
        except Exception:
            return None, f"HTTP {e.code}: {raw or e.reason}"
    except urllib.error.URLError as e:
        return None, (
            f"无法连接 Windows 本机算力执行桥 (127.0.0.1:{port}): {e.reason}。"
            "请确认 Windows 端 Claude Cage 正在运行且反向隧道处于已连接状态。"
        )
    except Exception as e:
        return None, str(e)


def text_result(text, is_error=False):
    return {
        "content": [{"type": "text", "text": text}],
        "isError": bool(is_error),
    }


def handle_tool_call(name, args):
    args = args if isinstance(args, dict) else {}

    if name == "local_env_info":
        refresh = bool(args.get("refresh", False))
        res, err = bridge_http("GET", "/env?refresh=1" if refresh else "/env", timeout=20)
        if err and not res:
            return text_result(err, is_error=True)
        return text_result(json.dumps(res, ensure_ascii=False, indent=2), is_error=False)

    if name == "local_exec":
        command = str(args.get("command") or "").strip()
        if not command:
            return text_result("Missing required parameter `command`.", is_error=True)
        cwd = str(args.get("cwd") or "").strip()
        timeout_sec = int(args.get("timeout_sec") or 120)
        timeout_sec = max(2, min(600, timeout_sec))
        res, err = bridge_http(
            "POST",
            "/exec",
            {"command": command, "cwd": cwd, "timeoutSec": timeout_sec},
            timeout=timeout_sec + 15,
        )
        if err and not res:
            return text_result(err, is_error=True)
        if res and res.get("error"):
            return text_result(str(res.get("error")), is_error=True)
        dur_s = round((res.get("durationMs") or 0) / 1000.0, 2)
        parts = [
            f"[Windows Local Exec] status={res.get('status')} exitCode={res.get('exitCode')} duration={dur_s}s jobId={res.get('jobId')}",
            f"cwd: {res.get('localCwd')} ({res.get('remotePath')})",
        ]
        if res.get("stdout"):
            parts.append("--- STDOUT ---\n" + res["stdout"])
        if res.get("stderr"):
            parts.append("--- STDERR ---\n" + res["stderr"])
        if not res.get("stdout") and not res.get("stderr"):
            parts.append("(no output)")
        is_err = res.get("status") != "completed" or res.get("exitCode") != 0
        return text_result("\n".join(parts), is_error=is_err)

    if name == "local_start_job":
        command = str(args.get("command") or "").strip()
        if not command:
            return text_result("Missing required parameter `command`.", is_error=True)
        cwd = str(args.get("cwd") or "").strip()
        timeout_sec = int(args.get("timeout_sec") or 0)
        timeout_sec = max(0, min(86400, timeout_sec))
        res, err = bridge_http(
            "POST",
            "/jobs/start",
            {"command": command, "cwd": cwd, "timeoutSec": timeout_sec},
            timeout=20,
        )
        if err:
            return text_result(err, is_error=True)
        return text_result(json.dumps(res, ensure_ascii=False, indent=2), is_error=False)

    if name == "local_job_status":
        job_id = str(args.get("job_id") or "").strip()
        if job_id:
            tail = max(1000, min(262144, int(args.get("tail_chars") or 16000)))
            q = urllib.parse.urlencode({"tail": tail})
            res, err = bridge_http("GET", f"/jobs/{urllib.parse.quote(job_id)}/logs?{q}", timeout=15)
            if err:
                return text_result(err, is_error=True)
            job = (res or {}).get("job") or {}
            dur_s = round((job.get("durationMs") or 0) / 1000.0, 2)
            parts = [
                f"Job {job.get('id')} | status={job.get('status')} | exitCode={job.get('exitCode')} | duration={dur_s}s",
                f"cwd: {job.get('localCwd')} ({job.get('remotePath')})",
                f"cmd: {job.get('command')}",
            ]
            if job.get("stdout"):
                parts.append("--- STDOUT ---\n" + job["stdout"])
            if job.get("stderr"):
                parts.append("--- STDERR ---\n" + job["stderr"])
            return text_result("\n".join(parts), is_error=False)

        res, err = bridge_http("GET", "/jobs", timeout=15)
        if err:
            return text_result(err, is_error=True)
        return text_result(json.dumps(res, ensure_ascii=False, indent=2), is_error=False)

    if name == "local_kill_job":
        if bool(args.get("kill_all", False)):
            res, err = bridge_http("POST", "/kill-all", {}, timeout=15)
            if err:
                return text_result(err, is_error=True)
            return text_result(json.dumps(res, ensure_ascii=False, indent=2), is_error=False)
        job_id = str(args.get("job_id") or "").strip()
        if not job_id:
            return text_result("Provide `job_id` or set `kill_all: true`.", is_error=True)
        res, err = bridge_http("POST", f"/jobs/{urllib.parse.quote(job_id)}/kill", {}, timeout=15)
        if err:
            return text_result(err, is_error=True)
        return text_result(json.dumps(res, ensure_ascii=False, indent=2), is_error=False)

    return text_result(f"Unknown tool: {name}", is_error=True)


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main():
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        if not isinstance(msg, dict):
            continue

        msg_id = msg.get("id")
        method = msg.get("method", "")
        params = msg.get("params") or {}

        # Notifications have no id and expect no reply
        if msg_id is None:
            continue

        if method == "initialize":
            req_ver = str(params.get("protocolVersion") or "2024-11-05")
            proto_ver = req_ver if req_ver in SUPPORTED_PROTOCOL_VERSIONS else "2024-11-05"
            emit(
                {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "result": {
                        "protocolVersion": proto_ver,
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "win-local-exec", "version": "1.0.0"},
                        "instructions": SERVER_INSTRUCTIONS,
                    },
                }
            )
        elif method == "ping":
            emit({"jsonrpc": "2.0", "id": msg_id, "result": {}})
        elif method == "tools/list":
            emit({"jsonrpc": "2.0", "id": msg_id, "result": {"tools": TOOLS}})
        elif method == "tools/call":
            tname = str(params.get("name") or "")
            targs = params.get("arguments") or {}
            res = handle_tool_call(tname, targs)
            emit({"jsonrpc": "2.0", "id": msg_id, "result": res})
        else:
            emit(
                {
                    "jsonrpc": "2.0",
                    "id": msg_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                }
            )


if __name__ == "__main__":
    main()
