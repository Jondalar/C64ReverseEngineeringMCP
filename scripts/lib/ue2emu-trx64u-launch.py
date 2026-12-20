#!/usr/bin/env python3
"""Spec 923 e2e — start the real trx64u (its .cor and app) under ue2emu, headless, and hand a node test the ports.

The recipe is the firmware repo's tools/emu_ops.py (its run(): the .cor's app image, the stick with the core's ROMs, an SD volume,
ue2emu on user-mode networking with the guest's TCP 80 and 4312 forwarded to free ports of 127.0.0.1, READY. from the core). This
script imports that file for the pieces and does only the start; the checks are the node script's.

    python3 -I ue2emu-trx64u-launch.py --emu-ops-dir <dir with emu_ops.py> --cor <trx64u.cor> --app <trx64u.elf> --ue2emu <bin> --roms <dir>

stdout: one JSON line `{"event":"ready","rest":P,"mon":M,"token":T|null,"work":D}` when the board answers READY. and (if the service
asks for one) a token was granted; `{"event":"failed","why":...}` and exit 2 otherwise. stderr: the progress. It ends the emulator and
removes its work directory when stdin closes (the node script ended, however it ended), on a line `quit`, on SIGTERM / SIGINT.
Ports and the work directory are the OS's; nothing here touches 4312 of this machine, the LAN or any other emulator.
"""
import argparse
import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

p = argparse.ArgumentParser()
p.add_argument("--emu-ops-dir", required=True)
p.add_argument("--cor", required=True)
p.add_argument("--app", required=True)
p.add_argument("--ue2emu", required=True)
p.add_argument("--roms", required=True)
p.add_argument("--timeout", type=int, default=300)
args = p.parse_args()
sys.path.insert(0, args.emu_ops_dir)
import emu_ops as E  # noqa: E402  (the firmware repo's own tool: a path given by the caller)


def out(obj):
    print(json.dumps(obj), flush=True)


state = {}
work = tempfile.mkdtemp(prefix="c64re-923-ue2emu-")
done = threading.Event()


def finish(*_):
    done.set()


def cleanup():
    try:
        E_finish = E.finish
        E_finish(state)
    except Exception as e:  # the emulator is ended by its process group below in any case
        E.say("finish: %r" % (e,))
    proc = state.get("proc")
    if proc and proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    shutil.rmtree(work, ignore_errors=True)


signal.signal(signal.SIGTERM, finish)
signal.signal(signal.SIGINT, finish)


def watch_stdin():
    try:
        for line in sys.stdin:
            if line.strip() == "quit":
                break
    finally:
        done.set()


threading.Thread(target=watch_stdin, daemon=True).start()

try:
    man, recs, cor = E.read_cor(args.cor)
    cid, name, version = man["id"], man["name"], man["version"]
    E.say("cor: %s (id %s, version %s), %d bytes" % (name, cid, version, len(cor)))
    image = E.run_image(args.app, man, recs[3], work)
    roms = os.path.join(work, "roms")
    shutil.copytree(args.roms, roms)
    stick = os.path.join(work, "stick")
    core = os.path.join(stick, "cores", cid, "roms")
    os.makedirs(core)
    for src, dst in E.CORE_ROMS:
        shutil.copyfile(os.path.join(roms, src), os.path.join(core, dst))
    with open(os.path.join(stick, "cores", cid + ".cor"), "wb") as f:
        f.write(cor)
    base = [args.ue2emu, "run"] + E.BOARD + ["--firmware", image, "--roms", roms, "--c64-roms", roms]
    sd = E.make_sd(base, work)
    ctl_port, rest_port, mon_port = E.free_ports(3)
    cmd = base + ["--flash", os.path.join(work, "flash.bin"), "--usb-dir", stick, "--usb-dir-work", os.path.join(work, "usbwork"),
                  "--sd", sd, "--headless", "--speed", "max", "--control", "127.0.0.1:%d" % ctl_port, "--net", "user",
                  "--hostfwd", "tcp:127.0.0.1:%d:80,tcp:127.0.0.1:%d:4312" % (rest_port, mon_port),
                  "--handover", "path=/Usb0/cores/%s.cor,core=%s,id=%s,version=%s" % (cid, name, cid, version),
                  "--max-seconds", str(args.timeout + 60)]
    E.say("ue2emu:", shlex.join(cmd))
    E.say("ports: control 127.0.0.1:%d, REST 127.0.0.1:%d -> 80, monitor 127.0.0.1:%d -> 4312" % (ctl_port, rest_port, mon_port))
    log = os.path.join(work, "emu.log")
    state["log"] = log
    with open(log, "w") as f:
        t0 = time.time()
        state["proc"] = proc = subprocess.Popen(cmd, stdout=f, stderr=subprocess.STDOUT, cwd=work, start_new_session=True)
    deadline = t0 + args.timeout
    state["ctl"] = ctl = E.Control(ctl_port, deadline, proc)
    E.wait_ready(ctl, proc, E.Log(log), name, t0, deadline)
    rest = E.Rest(rest_port, deadline)
    rest.get("/v1/ops?from=0")  # a 401 is answered with POST /v1/ui/grant (what the person at the board's UI service does)
    out({"event": "ready", "rest": rest_port, "mon": mon_port, "token": rest.token, "work": work})
    done.wait()
except BaseException as e:  # noqa: BLE001
    out({"event": "failed", "why": "%s: %s" % (type(e).__name__, e)})
    cleanup()
    sys.exit(2)
cleanup()
