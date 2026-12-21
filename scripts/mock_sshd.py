# -*- coding: utf-8 -*-
"""
本地 mock SSH 服务器（仅开发自测用，Python + paramiko 版）：
- 监听 127.0.0.1（默认 2222，账号 test / 密码 test123），可用环境变量换端口/账号：
  MOCK_PORT / MOCK_USER / MOCK_PASS
- shell：简单行式终端（echo/ls/pwd/whoami）
- exec：支持监控采集脚本（===YST_*=== 标记）、rm -rf 与假 docker 命令
  （ps -a / start / stop / restart / rm 改内存状态；logs -f 常驻流；exec -it 交互式容器终端）
- direct-tcpip：支持跳板机测试（forwardOut 打洞，任意目标放行，本机 mock 无安全顾虑）
- SFTP 子系统：paramiko.SFTPServer + 本地目录实现，数据落在 ./mock-sftp-root-{port}

用法：python scripts/mock_sshd.py
"""
import errno
import json
import os
import posixpath
import re
import shlex
import shutil
import socket
import stat as stat_mod
import sys
import threading
import time

import paramiko

if os.environ.get("MOCK_DEBUG"):
    paramiko.util.log_to_file(os.path.join(os.path.dirname(os.path.abspath(__file__)), "mock_sshd.log"), level="DEBUG")

HOST = "127.0.0.1"
PORT = int(os.environ.get("MOCK_PORT", "2222"))
USER = os.environ.get("MOCK_USER", "test")
PASS = os.environ.get("MOCK_PASS", "test123")
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mock-sftp-root-%d" % PORT)
os.makedirs(ROOT, exist_ok=True)
with open(os.path.join(ROOT, "hello.txt"), "w", encoding="utf-8") as f:
    f.write("hello from mock sftp\n")
with open(os.path.join(ROOT, "this-is-%d.txt" % PORT), "w", encoding="utf-8") as f:
    f.write("marker of instance %d\n" % PORT)
os.makedirs(os.path.join(ROOT, "subdir"), exist_ok=True)

def close_channel_eof(channel):
    """exec 类通道统一收尾：关通道（paramiko close 会补发 EOF + exit-status）。
    注意不要 shutdown_write：它同步插队发 EOF，会跑到还在发送队列里的 data 之前，输出丢失。"""
    try:
        channel.close()
    except Exception:
        pass


host_key = paramiko.RSAKey.generate(2048)

MONITOR_OUTPUT = "\n".join(
    [
        "===YST_CPU_A===",
        "cpu  1000 0 500 5000 100 0 0 0",
        "cpu  1200 0 560 5100 100 0 0 0",
        "===YST_MEM===",
        "MemTotal: 16384000 kB",
        "MemAvailable: 8192000 kB",
        "SwapTotal: 2097152 kB",
        "SwapFree: 1048576 kB",
        "===YST_LOAD===",
        "0.10 0.20 0.30",
        "===YST_UP===",
        "123456.78",
        "===YST_DF===",
        "/dev/sda1 51000000000 25000000000 1000000 50% /",
        "tmpfs 1000000 0 1000 0% /dev/shm",
        "===YST_NET===",
        "Inter-|   Receive                                                |  Transmit",
        " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
        "  eth0: 1234567890 10000    0    0    0     0          0         0  987654321 20000    0    0    0     0       0          0",
        "    lo:      100      2    0    0    0     0          0         0        100     2    0    0    0     0       0          0",
        "===YST_END===",
    ]
)


def mock_shell_line(line: str) -> str:
    cmd = line.strip()
    if not cmd:
        return ""
    if cmd == "exit":
        return "__exit__"
    if cmd.startswith("echo "):
        return cmd[5:] + "\r\n"
    if cmd == "pwd":
        return "/home/test\r\n"
    if cmd == "whoami":
        return "test\r\n"
    if cmd == "ls":
        return "hello.txt\tsubdir\r\n"
    if cmd.startswith("sleep "):
        return ""
    return "mock: command not found: %s\r\n" % cmd


def mock_exec(cmd: str) -> str:
    if "===YST_CPU_A===" in cmd:
        return MONITOR_OUTPUT
    # ---- 假 Docker（e2e 用） ----
    if cmd.startswith("docker --version"):
        return "Docker version 24.0.7, build afdd53b\n"
    if cmd.startswith("docker stats"):
        return mock_docker_stats(cmd)
    if cmd.startswith("docker ps"):
        # {{.Image}} 简写格式：输出容器镜像名列表（镜像 inUse 统计用）
        if ".Image" in cmd:
            return "\n".join(c["image"] for c in MOCK_CONTAINERS if ("-a" in cmd or c["state"] == "running")) + "\n"
        # {{.Names}}\t{{.Mounts}} 简写格式：卷 links 解析用（名字\t挂载串，每容器一行）
        if ".Names" in cmd and ".Mounts" in cmd:
            rows = [(c["name"], c.get("mounts", "")) for c in MOCK_CONTAINERS if ("-a" in cmd or c["state"] == "running")]
            return "\n".join("%s\t%s" % r for r in rows) + "\n"
        return mock_docker_ps("-a" in cmd)
    m = re.match(r"^docker (start|stop|restart|rm) ([0-9a-f]+)", cmd)
    if m:
        return mock_docker_action(m.group(1), m.group(2))
    if cmd.startswith("docker images"):
        return "\n".join(json.dumps(i) for i in MOCK_IMAGES) + "\n"
    m = re.match(r"^docker rmi (.+)$", cmd)
    if m:
        ref = m.group(1).strip()
        for i in MOCK_IMAGES:
            if i["ID"].startswith(ref) or f"{i['Repository']}:{i['Tag']}" == ref:
                MOCK_IMAGES.remove(i)
                return "Untagged: %s\n" % ref
        return ""
    if cmd.startswith("docker image prune"):
        return "Total reclaimed space: 318MB\n"
    if cmd.startswith("docker volume prune"):
        return "Total reclaimed space: 96MB\n"
    if cmd.startswith("docker volume ls"):
        return "\n".join(json.dumps(v) for v in MOCK_VOLUMES) + "\n"
    m = re.match(r"^docker volume rm (\S+)$", cmd)
    if m:
        for v in MOCK_VOLUMES:
            if v["Name"] == m.group(1):
                MOCK_VOLUMES.remove(v)
                return v["Name"] + "\n"
        return ""
    if cmd.startswith("docker network"):
        # network inspect（含 $(docker network ls -q) 未展开，mock 直接给全部）
        if "inspect" in cmd:
            return "\n".join(json.dumps(n) for n in MOCK_NETWORKS) + "\n"
        if "ls" in cmd:
            return "\n".join(n["Id"] for n in MOCK_NETWORKS) + "\n"
        m = re.match(r"^docker network rm (\S+)$", cmd)
        if m:
            for n in MOCK_NETWORKS:
                if n["Id"].startswith(m.group(1)) or n["Name"] == m.group(1):
                    if n["Name"] in ("bridge", "host", "none"):
                        return ""
                    MOCK_NETWORKS.remove(n)
                    return n["Name"] + "\n"
            return ""
        return ""
    m = re.search(r"docker inspect ([0-9a-f]+)", cmd)
    if m and "--format" in cmd:
        return mock_docker_inspect(m.group(1))
    if cmd.startswith("rm -rf"):
        # 真实执行删除（目标限制在 SFTP root 内），供 e2e 验证远端删除
        for tok in shlex.split(cmd)[1:]:
            if not tok.startswith("/"):
                continue
            local = os.path.normpath(os.path.join(ROOT, *tok.split("/")))
            if not (local.startswith(ROOT) and os.path.exists(local)):
                continue
            if os.path.isdir(local):
                shutil.rmtree(local, ignore_errors=True)
            else:
                os.remove(local)
        return ""
    if "/proc/stat" in cmd:
        return "cpu  1000 0 500 5000 100 0 0 0"
    if cmd.startswith("echo "):
        # 批量执行 E2E 用：回显参数
        return cmd[5:] + "\n"
    return ""


# ============ 假 Docker 状态（内存态，docker start/stop 等操作会改它） ============

MOCK_CONTAINERS = [
    {
        "id": "c" * 64,
        "name": "web",
        "image": "nginx:1.25",
        "state": "running",
        "status": "Up 2 hours",
        "ports": "0.0.0.0:80->80/tcp, 443->443/tcp",
        "labels": "com.docker.compose.project=webstack",
        "created": "2026-12-01 10:00:00 +0000 UTC",
        "cpu": "3.12%",
        "mem": "84MiB / 512MiB",
        "mounts": "web-stack_nginx-conf,/etc/nginx/conf.d:/etc/nginx/conf.d",
    },
    {
        "id": "d" * 64,
        "name": "old-cache",
        "image": "redis:7-alpine",
        "state": "exited",
        "status": "Exited (0) 3 hours ago",
        "ports": "",
        "labels": "",
        "created": "2026-11-28 09:00:00 +0000 UTC",
        "cpu": "0.80%",
        "mem": "36MiB / 256MiB",
    },
]

MOCK_IMAGES = [
    {"ID": "i" * 64, "Repository": "nginx", "Tag": "1.25", "Size": "187MB", "CreatedAt": "2026-11-28 09:00:00 +0000 UTC"},
    {"ID": "j" * 64, "Repository": "redis", "Tag": "7-alpine", "Size": "40MB", "CreatedAt": "2026-11-28 09:00:00 +0000 UTC"},
    {"ID": "x" * 64, "Repository": "<none>", "Tag": "<none>", "Size": "318MB", "CreatedAt": "2026-12-01 09:00:00 +0000 UTC"},
]

MOCK_VOLUMES = [
    {"Name": "web-stack_nginx-conf", "Driver": "local", "Mountpoint": "/var/lib/docker/volumes/web-stack_nginx-conf/_data", "Links": "web"},
    {"Name": "orphan-vol", "Driver": "local", "Mountpoint": "/var/lib/docker/volumes/orphan-vol/_data", "Links": ""},
]

MOCK_NETWORKS = [
    {
        "Id": "a" * 64, "Name": "bridge", "Driver": "bridge",
        "IPAM": {"Config": [{"Subnet": "172.17.0.0/16", "Gateway": "172.17.0.1"}]},
        "Containers": {"k1": {"Name": "web", "IPv4Address": "172.17.0.2/16"}},
    },
    {
        "Id": "b" * 64, "Name": "web-stack_default", "Driver": "bridge",
        "IPAM": {"Config": [{"Subnet": "172.18.0.0/16", "Gateway": "172.18.0.1"}]},
        "Containers": {"k2": {"Name": "web", "IPv4Address": "172.18.0.2/16"}},
    },
    {
        "Id": "e" * 64, "Name": "host", "Driver": "host",
        "IPAM": {"Config": []},
        "Containers": {},
    },
]


def mock_docker_ps(all_containers: bool) -> str:
    """docker ps [-a] --format json：每个容器一行 ndjson"""
    lines = []
    for c in MOCK_CONTAINERS:
        if c["state"] != "running" and not all_containers:
            continue
        lines.append(
            json.dumps(
                {
                    "ID": c["id"],
                    "Names": c["name"],
                    "Image": c["image"],
                    "State": c["state"],
                    "Status": c["status"],
                    "Ports": c["ports"],
                    "Labels": c["labels"],
                    "CreatedAt": c["created"],
                    "RunningFor": "n/a",
                    "Command": '"/bin/sh"',
                    "LocalVolumes": "0",
                    "Mounts": c.get("mounts", ""),
                    "Networks": "bridge",
                    "Size": "0B",
                }
            )
        )
    return "\n".join(lines) + "\n"


def mock_docker_action(action: str, cid: str) -> str:
    """docker start/stop/restart/rm：改内存状态并回显容器 ID（模拟真 CLI 行为）"""
    for c in MOCK_CONTAINERS:
        if c["id"].startswith(cid) or c["name"] == cid:
            if action in ("stop", "rm"):
                c["state"] = "exited"
                c["status"] = "Exited (0) 1 second ago"
            else:
                c["state"] = "running"
                c["status"] = "Up 1 second"
            if action == "rm":
                MOCK_CONTAINERS.remove(c)
            return c["id"] + "\n"
    return ""  # 未找到：真实 docker 会 exit 1，mock 简化为空输出


def mock_docker_container_name(cmd: str) -> str:
    """从 docker exec 命令里解析容器名（找不到回退 id 前 12 位）"""
    m = re.search(r"docker exec(?: -\w+ )* ([0-9a-f]+)", cmd)
    if not m:
        return "container"
    cid = m.group(1)
    for c in MOCK_CONTAINERS:
        if c["id"].startswith(cid) or c["name"] == cid:
            return c["name"]
    return cid[:12]


def mock_docker_stats(cmd: str) -> str:
    """docker stats --no-stream --format json：运行中容器各一行；带容器 ID 参数时过滤"""
    m = re.search(r"([0-9a-f]{12,})\s*$", cmd)  # 命令末尾的 hex = 容器 ID
    only = m.group(1) if m else ""
    lines = []
    for c in MOCK_CONTAINERS:
        if c["state"] != "running":
            continue
        if only and not c["id"].startswith(only):
            continue
        lines.append(json.dumps({
            "Container": c["id"], "Name": c["name"],
            "CPUPerc": c["cpu"], "MemUsage": c["mem"], "NetIO": "1.2GB / 340MB",
            "BlockIO": "56MB / 0B", "PIDs": "3",
        }))
    return "\n".join(lines) + "\n" if lines else ""


def mock_docker_inspect(cid: str) -> str:
    """docker inspect <id> --format json：按 MOCK_CONTAINERS 生成详情"""
    for c in MOCK_CONTAINERS:
        if c["id"].startswith(cid) or c["name"] == cid:
            running = c["state"] == "running"
            return json.dumps({
                "Name": "/" + c["name"],
                "Created": "2026-12-01T10:00:00.000000000Z",
                "State": {"Status": c["state"], "Health": {"Status": "healthy"} if running else None},
                "Config": {
                    "Image": c["image"],
                    "Env": ["TZ=Asia/Shanghai", "WORKERS=4"],
                    "Cmd": ["nginx", "-g", "daemon off;"],
                    "Entrypoint": None,
                },
                "HostConfig": {
                    "PortBindings": {"80/tcp": [{"HostIp": "0.0.0.0", "HostPort": "80"}]},
                    "Binds": ["/data/conf:/etc/nginx/conf.d:ro"],
                    "RestartPolicy": {"Name": "unless-stopped"},
                    "NetworkMode": "bridge",
                },
                "NetworkSettings": {
                    "Ports": {"80/tcp": [{"HostIp": "0.0.0.0", "HostPort": "80"}]} if running else {},
                    "Networks": {"bridge": {"IPAddress": "172.17.0.2"}} if running else {},
                },
                "Mounts": [{"Type": "bind", "Source": "/data/conf", "Destination": "/etc/nginx/conf.d", "RW": False}],
            })
    return ""


class StubServer(paramiko.ServerInterface):
    def __init__(self):
        # direct-tcpip 通道号 -> 目标 (host, port)：accept() 循环按 chanid 匹配后启动桥接
        self.direct_dests = {}

    def check_auth_password(self, username, password):
        print("[mock:%d] auth: %s" % (PORT, username), flush=True)
        if (username, password) == (USER, PASS):
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def get_allowed_auths(self, username):
        return "password"

    def check_channel_request(self, kind, chanid):
        print("[mock:%d] channel request: %s" % (PORT, kind), flush=True)
        if kind in ("session",):
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    # ---- 跳板机测试：direct-tcpip 打洞（forwardOut 的服务端） ----
    # 只记录通道目标并放行；paramiko 4.0 中 direct-tcpip 通道经 accept() 队列交付，
    # 桥接由 serve_client 的 accept 循环启动（见 bridge_direct）

    def check_channel_direct_tcpip_request(self, chanid, origin, destination):
        print("[mock:%d] direct-tcpip: %s -> %s" % (PORT, origin, destination), flush=True)
        self.direct_dests[chanid] = destination
        return paramiko.OPEN_SUCCEEDED

    def check_channel_pty_request(self, channel, term, width, height, pixelwidth, pixelheight, modes):
        print("[mock] pty request:", term, flush=True)
        return True

    def check_channel_shell_request(self, channel):
        print("[mock] shell request", flush=True)
        threading.Thread(target=self._run_shell, args=(channel,), daemon=True).start()
        return True

    def _run_shell(self, channel):
        try:
            channel.sendall("Welcome to MOCK-SSH server (test/test123)\r\n")
            buf = ""
            while True:
                data = channel.recv(4096)
                if not data:
                    break
                buf += data.decode("utf-8", "replace")
                while "\r" in buf:
                    line, buf = buf.split("\r", 1)
                    line = line.replace("\n", "")
                    out = mock_shell_line(line)
                    if out == "__exit__":
                        channel.sendall("logout\r\n")
                        channel.close()
                        return
                    if out:
                        channel.sendall(out)
                    channel.sendall("test@mock:~$ ")
        except Exception:
            pass
        finally:
            close_channel_eof(channel)

    def check_channel_exec_request(self, channel, command):
        cmd = command.decode("utf-8", "replace")
        if cmd.startswith("tail "):
            # tail -n N -F -- '路径'：跟随真实本地文件（日志跟踪 E2E 用），截断视为轮转重读
            threading.Thread(target=self._run_tail, args=(channel, cmd), daemon=True).start()
            return True
        if cmd.startswith("docker logs"):
            # docker logs -f：常驻流（tail 一次 + 周期追加），客户端断开时 sendall 抛错自然结束
            threading.Thread(target=self._run_docker_logs, args=(channel, cmd), daemon=True).start()
            return True
        if cmd.startswith("docker events"):
            # docker events：常驻流，周期输出事件 json 行
            threading.Thread(target=self._run_docker_events, args=(channel,), daemon=True).start()
            return True
        if cmd.startswith("docker pull"):
            # docker pull：流式几行后正常结束
            threading.Thread(target=self._run_docker_pull, args=(channel, cmd), daemon=True).start()
            return True
        if cmd.startswith("docker exec"):
            # docker exec -it：交互式容器终端（行式回显，prompt 为容器风格）
            threading.Thread(target=self._run_docker_exec, args=(channel, cmd), daemon=True).start()
            return True
        threading.Thread(target=self._run_exec, args=(channel, command), daemon=True).start()
        return True

    def _run_tail(self, channel, cmd):
        """假 tail -n N -F -- '路径'：回读最后 N 行后跟随真实文件；文件不存在走 stderr + exit 1"""
        try:
            time.sleep(0.05)
            m = re.match(r"^tail\s+-n\s+(\d+)\s+-F\s+--\s+'(.*)'$", cmd)
            if not m:
                channel.sendall_stderr("mock tail: unsupported args\r\n")
                channel.send_exit_status(1)
                return
            n = int(m.group(1))
            path = m.group(2).replace("\\'", "'")
            if not os.path.exists(path):
                channel.sendall_stderr("tail: cannot open '%s' for reading: No such file or directory\r\n" % path)
                channel.send_exit_status(1)
                return
            with open(path, "r", encoding="utf-8", errors="replace") as f:
                lines = f.readlines()
            channel.sendall("".join(lines[-n:]))
            offset = os.path.getsize(path)
            # 跟随：增长读增量；变小视为截断/轮转，重读全量（客户端 pause 时 sendall 阻塞，天然模拟背压）
            while True:
                time.sleep(0.4)
                size = os.path.getsize(path)
                if size < offset:
                    with open(path, "r", encoding="utf-8", errors="replace") as f:
                        channel.sendall("tail: %s: file truncated\r\n" % path + f.read())
                    offset = os.path.getsize(path)
                elif size > offset:
                    with open(path, "r", encoding="utf-8", errors="replace") as f:
                        f.seek(offset)
                        channel.sendall(f.read())
                    offset = size
        except Exception:
            pass  # 客户端断开 -> sendall 抛错自然结束
        finally:
            close_channel_eof(channel)

    def _run_exec(self, channel, command):
        try:
            # 等 transport 主循环先把 exec 成功回复发出：否则本线程的 close
            # 可能抢在回复之前写出，客户端会判定 Unable to exec
            time.sleep(0.05)
            channel.sendall(mock_exec(command.decode("utf-8", "replace")))
            channel.send_exit_status(0)
        except Exception as e:  # exec 线程异常必须可见（否则只会表现为客户端挂死）
            print("[mock] exec thread error: %r" % e, file=sys.stderr, flush=True)
        finally:
            close_channel_eof(channel)

    def _run_docker_logs(self, channel, cmd):
        """假 docker logs -f：两行 tail 后每 1.2s 追加一行（带 -t 时间戳）"""
        try:
            time.sleep(0.05)
            name = mock_docker_container_name(cmd)
            n = 1
            while True:
                ts = time.strftime("%Y-%m-%dT%H:%M:%S.000000000Z", time.gmtime())
                channel.sendall("%s mock log line %d of %s\r\n" % (ts, n, name))
                n += 1
                time.sleep(1.2 if n > 2 else 0.05)  # 前两行算 tail，立即发出
        except Exception:
            pass  # 客户端 stopLogs/断开 -> sendall 抛错退出
        finally:
            close_channel_eof(channel)

    def _run_docker_events(self, channel):
        """假 docker events：每 1.5s 一行事件 json，轮换动作；客户端断开时 sendall 抛错退出"""
        actions = [
            ("container", "start", {"name": "web", "image": "nginx:1.25"}),
            ("container", "die", {"name": "old-cache", "exitCode": "0", "image": "redis:7-alpine"}),
            ("image", "pull", {"name": "nginx:1.25"}),
            ("network", "connect", {"name": "web-stack_default", "container": "web"}),
            ("volume", "mount", {"name": "web-stack_nginx-conf"}),
        ]
        i = 0
        try:
            time.sleep(0.1)
            while True:
                t, a, attrs = actions[i % len(actions)]
                now = time.time()
                channel.sendall(json.dumps({
                    "Type": t, "Action": a,
                    "Actor": {"ID": "c" * 60 + format(i % 2, "x"), "Attributes": attrs},
                    "time": int(now), "timeNano": int(now * 1e9),
                }) + "\n")
                i += 1
                time.sleep(1.5)
        except Exception:
            pass
        finally:
            close_channel_eof(channel)

    def _run_docker_pull(self, channel, cmd):
        """假 docker pull：几行进度后结束（渲染端按行消费）"""
        try:
            time.sleep(0.05)
            ref = cmd.split()[-1]
            for line in (
                "%s: Pulling from library" % ref,
                "a7c4e91f: Pull complete",
                "8b2e0d73: Pull complete",
                "Digest: sha256:%s" % ("0" * 64),
                "Status: Downloaded newer image for %s" % ref,
            ):
                channel.sendall(line + "\r\n")
                time.sleep(0.15)
            channel.send_exit_status(0)
        except Exception:
            pass
        finally:
            close_channel_eof(channel)

    def _run_docker_exec(self, channel, cmd):
        """假 docker exec -it：与 shell 相同的行式回显，prompt 换容器风格"""
        try:
            name = mock_docker_container_name(cmd)
            prompt = "root@%s:/# " % name
            channel.sendall("Welcome to mock container %s\r\n" % name)
            buf = ""
            while True:
                data = channel.recv(4096)
                if not data:
                    break
                buf += data.decode("utf-8", "replace")
                while "\r" in buf:
                    line, buf = buf.split("\r", 1)
                    line = line.replace("\n", "")
                    out = mock_shell_line(line)
                    if out == "__exit__":
                        channel.sendall("logout\r\n")
                        channel.close()
                        return
                    if out:
                        channel.sendall(out)
                    channel.sendall(prompt)
        except Exception:
            pass
        finally:
            close_channel_eof(channel)


# ---------------- SFTP 服务端（本地目录实现） ----------------


class StubSFTPHandle(paramiko.SFTPHandle):
    def stat(self):
        try:
            return paramiko.SFTPAttributes.from_stat(os.fstat(self.readfile.fileno()))
        except OSError as e:
            return paramiko.SFTPServer.convert_errno(e.errno)

    def chattr(self, attr):
        return paramiko.SFTPServer.set_file_attr(self.filename, attr)


class SFTPServerInterface(paramiko.SFTPServerInterface):
    """以 ROOT 为根的本地文件系统 SFTP 实现"""

    def __init__(self, server, root, *largs, **kwargs):
        # 新版 paramiko 的 SFTPServerInterface 要求 server 位置参数，需透传
        super().__init__(server, *largs, **kwargs)
        self.root = root

    def _realpath(self, path):
        # 归一化到 ROOT 内的绝对路径
        out = os.path.normpath(os.path.join(self.root, *path.split("/")))
        if os.sep != "/":
            out = out.replace(os.sep, "/")
        if not out.startswith(self.root.replace(os.sep, "/")):
            raise IOError("path out of root")
        return out

    def session_started(self):
        pass

    def open(self, path, flags, attr):
        # paramiko 4.0 传入的 flags 已是 os.O_* 标志（旧版是 SFTP 标志位 0x1/0x2/0x8/0x10），
        # 直接交给 os.open 处理创建/截断等语义，再包装成可随机读写的文件对象
        local = self._realpath(path)
        try:
            fd = os.open(local, flags | getattr(os, "O_BINARY", 0))
            handle = StubSFTPHandle(flags)
            handle.filename = local
            fh = os.fdopen(fd, "r+b")
            handle.readfile = fh
            handle.writefile = fh
            return handle
        except OSError as e:
            print("[mock:%d] sftp open error: path=%s local=%s err=%s" % (PORT, path, local, e), file=sys.stderr, flush=True)
            return paramiko.SFTPServer.convert_errno(e.errno)

    def list_folder(self, path):
        local = self._realpath(path)
        try:
            out = []
            for name in os.listdir(local):
                st = os.stat(os.path.join(local, name))
                attrs = paramiko.SFTPAttributes.from_stat(st)
                attrs.filename = name
                attrs.longname = paramiko.SFTPServer._longname(name, attrs) if hasattr(paramiko.SFTPServer, "_longname") else "%s %d %s" % (
                    "d" if stat_mod.S_ISDIR(st.st_mode) else "-", st.st_size, name
                )
                # 保障 longname 首字符是类型标记（应用端依赖它判断类型）
                attrs.longname = ("d" if stat_mod.S_ISDIR(st.st_mode) else "-") + "rwxr-xr-x 1 test test %d Jan  1 2025 %s" % (st.st_size, name)
                out.append(attrs)
            return out
        except OSError as e:
            return paramiko.SFTPServer.convert_errno(e.errno)

    def stat(self, path):
        try:
            return paramiko.SFTPAttributes.from_stat(os.stat(self._realpath(path)))
        except OSError as e:
            return paramiko.SFTPServer.convert_errno(e.errno)

    def lstat(self, path):
        try:
            return paramiko.SFTPAttributes.from_stat(os.lstat(self._realpath(path)))
        except OSError as e:
            return paramiko.SFTPServer.convert_errno(e.errno)

    def remove(self, path):
        try:
            os.remove(self._realpath(path))
            return paramiko.SFTP_OK
        except OSError as e:
            return paramiko.SFTPServer.convert_errno(e.errno)

    def rename(self, oldpath, newpath):
        try:
            os.rename(self._realpath(oldpath), self._realpath(newpath))
            return paramiko.SFTP_OK
        except OSError as e:
            return paramiko.SFTPServer.convert_errno(e.errno)

    def mkdir(self, path, attr):
        try:
            os.mkdir(self._realpath(path))
            return paramiko.SFTP_OK
        except OSError as e:
            return paramiko.SFTPServer.convert_errno(e.errno)

    def rmdir(self, path):
        try:
            os.rmdir(self._realpath(path))
            return paramiko.SFTP_OK
        except OSError as e:
            return paramiko.SFTPServer.convert_errno(e.errno)

    def realpath(self, path):
        if path in (".", ""):
            return "/"
        return "/" + posixpath.normpath(path).lstrip("/")

    def chattr(self, path, attr):
        return paramiko.SFTP_OK


def bridge_direct(chan, destination):
    """把 direct-tcpip 通道与目标 socket 双向桥接（各一个方向的泵线程）"""
    try:
        dst = socket.create_connection(destination, timeout=10)
    except Exception as e:
        print("[mock:%d] direct-tcpip connect failed: %s" % (PORT, e), flush=True)
        chan.close()
        return

    def pump(reader, writer, on_eof):
        try:
            while True:
                data = reader.recv(4096)
                if not data:
                    break
                writer.sendall(data)
        except Exception:
            pass
        finally:
            try:
                on_eof()
            except Exception:
                pass

    threading.Thread(target=pump, args=(chan, dst, dst.close), daemon=True).start()
    threading.Thread(target=pump, args=(dst, chan, chan.close), daemon=True).start()


def serve_client(conn, addr):
    transport = paramiko.Transport(conn)
    transport.add_server_key(host_key)
    transport.set_subsystem_handler("sftp", paramiko.SFTPServer, SFTPServerInterface, ROOT)
    try:
        stub = StubServer()
        transport.start_server(server=stub)
        # 保持通道存活（shell/sftp 由回调与子系统处理）。
        # 必须持有 accept 返回的 channel 引用：丢弃会被引用计数 GC 立刻回收，
        # channel 析构发送 EOF/close，后续 pty/shell 请求全部落到死通道上
        channels = []
        while transport.is_active():
            chan = transport.accept(30)
            if chan is None:
                continue
            channels.append(chan)
            # direct-tcpip 通道（跳板打洞）：按记录的目标启动桥接
            dest = stub.direct_dests.pop(chan.chanid, None)
            if dest:
                threading.Thread(target=bridge_direct, args=(chan, dest), daemon=True).start()
    except Exception as e:
        print("client %s ended: %s" % (addr, e), file=sys.stderr)
    finally:
        try:
            transport.close()
        except Exception:
            pass


def main():
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((HOST, PORT))
    sock.listen(8)
    print("mock sshd listening on %s:%d (user=%s pass=%s, sftp root=%s)" % (HOST, PORT, USER, PASS, ROOT), flush=True)
    while True:
        conn, addr = sock.accept()
        threading.Thread(target=serve_client, args=(conn, addr), daemon=True).start()


if __name__ == "__main__":
    main()
