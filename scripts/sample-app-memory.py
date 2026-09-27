#!/usr/bin/env python3
"""Bounded external macOS memory samples for an explicit native app PID.

Uses the same 96-byte rusage_info_v0 ABI and responsibility attribution as
src-tauri/src/diagnostics.rs. Does not inspect process arguments/environment.
"""
import argparse
import ctypes as C
import datetime
import json
import math
import os
from pathlib import Path
import resource
import sys
import time


class RusageInfoV0(C.Structure):
    _fields_ = [("uuid", C.c_uint8 * 16), ("counters", C.c_uint64 * 10)]


class MacProcesses:
    def __init__(self):
        if sys.platform != "darwin":
            raise RuntimeError("This sampler requires macOS")
        self.lib = C.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        self.lib.proc_listpids.argtypes = [C.c_uint32, C.c_uint32, C.c_void_p, C.c_int]
        self.lib.proc_listpids.restype = C.c_int
        self.lib.proc_pidpath.argtypes = [C.c_int, C.c_void_p, C.c_uint32]
        self.lib.proc_pidpath.restype = C.c_int
        self.lib.proc_pid_rusage.argtypes = [C.c_int, C.c_int, C.c_void_p]
        self.lib.proc_pid_rusage.restype = C.c_int
        try:
            self.responsible = C.CDLL(None).responsibility_get_pid_responsible_for_pid
            self.responsible.argtypes = [C.c_int]
            self.responsible.restype = C.c_int
        except AttributeError:
            self.responsible = None

    def pids(self):
        needed = self.lib.proc_listpids(1, 0, None, 0)
        if needed <= 0:
            raise RuntimeError("Process enumeration unavailable")
        for _ in range(3):
            pids = (C.c_int * (needed // C.sizeof(C.c_int) + 256))()
            written = self.lib.proc_listpids(1, 0, pids, C.sizeof(pids))
            if written <= 0:
                raise RuntimeError("Process enumeration unavailable")
            if written < C.sizeof(pids):
                return [pid for pid in pids[: written // C.sizeof(C.c_int)] if pid > 0]
            needed = C.sizeof(pids) * 2
        raise RuntimeError("Process enumeration repeatedly truncated")

    def usage(self, pid):
        usage = RusageInfoV0()
        if self.lib.proc_pid_rusage(pid, 0, C.byref(usage)) != 0:
            raise RuntimeError(f"Memory unreadable for PID {pid} (exited or inaccessible)")
        name = C.create_string_buffer(4096)
        length = self.lib.proc_pidpath(pid, name, len(name))
        return {
            "pid": pid,
            "name": Path(name.value.decode(errors="replace")).name if length > 0 else "unknown",
            "rssBytes": usage.counters[6],
            "footprintBytes": usage.counters[7],
            "startAbsoluteTime": usage.counters[8],
        }


def take_sample(probe, pid, expected_start, elapsed):
    sample = {
        "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "timestampUnixMs": time.time_ns() // 1_000_000,
        "elapsedMs": round(elapsed * 1000, 3),
        "main": None,
        "helpers": [],
        "attributionVerified": False,
        "totalRssBytes": None,
        "totalFootprintBytes": None,
        "errors": [],
    }
    try:
        main = probe.usage(pid)
        if main["startAbsoluteTime"] != expected_start:
            raise RuntimeError("Target PID was reused; refusing to sample replacement process")
        sample["main"] = main
        if probe.responsible is None:
            raise RuntimeError("macOS responsibility symbol unavailable")
        for helper in probe.pids():
            if helper != pid and probe.responsible(helper) == pid:
                try:
                    sample["helpers"].append(probe.usage(helper))
                except RuntimeError as error:
                    sample["errors"].append(str(error))
        sample["helpers"].sort(key=lambda item: item["pid"])
        if not any("WebKit.WebContent" in item["name"] for item in sample["helpers"]):
            sample["errors"].append("No attributed WebContent process; helper memory unverified")
        if not sample["errors"]:
            sample["attributionVerified"] = True
            for source, target in [("rssBytes", "totalRssBytes"), ("footprintBytes", "totalFootprintBytes")]:
                sample[target] = main[source] + sum(item[source] for item in sample["helpers"])
    except RuntimeError as error:
        sample["errors"].append(str(error))
    sample["sampleCompletedAtUnixMs"] = time.time_ns() // 1_000_000
    return sample


def self_check():
    assert C.sizeof(RusageInfoV0) == 96
    assert RusageInfoV0.counters.offset == 16
    probe = MacProcesses()
    own = probe.usage(os.getpid())
    peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    assert 1024 * 1024 < own["rssBytes"] <= peak
    assert 1024 * 1024 < own["footprintBytes"] < 64 * 1024**3
    assert os.getpid() in probe.pids()
    no_webkit = take_sample(probe, os.getpid(), own["startAbsoluteTime"], 0)
    assert not no_webkit["attributionVerified"]
    assert no_webkit["totalRssBytes"] is None
    reused = take_sample(probe, os.getpid(), own["startAbsoluteTime"] + 1, 0)
    assert reused["main"] is None and "reused" in reused["errors"][0]
    class Fixture:
        responsible = staticmethod(lambda pid: 1)

        def pids(self):
            return [1, 2, 3]

        def usage(self, pid):
            return {"pid": pid, "name": "com.apple.WebKit.WebContent" if pid == 2 else "network",
                    "rssBytes": pid * 10, "footprintBytes": pid * 7, "startAbsoluteTime": 123}

    aggregate = take_sample(Fixture(), 1, 123, 0)
    assert aggregate["attributionVerified"]
    assert aggregate["totalRssBytes"] == 60 and aggregate["totalFootprintBytes"] == 42
    assert len(aggregate["helpers"]) == 2

    class VanishedHelper(Fixture):
        def usage(self, pid):
            if pid == 3:
                raise RuntimeError("Helper vanished")
            return super().usage(pid)

    partial = take_sample(VanishedHelper(), 1, 123, 0)
    assert not partial["attributionVerified"] and partial["totalRssBytes"] is None
    print("PASS: ABI, live RSS/footprint, enumeration, absent WebContent, PID reuse, helper totals, partial attribution")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pid", type=int)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--duration", type=float, default=60)
    parser.add_argument("--interval", type=float, default=0.25)
    parser.add_argument("--self-check", action="store_true")
    args = parser.parse_args()
    if args.self_check:
        self_check()
        return
    if not args.pid or args.pid <= 0 or args.output is None:
        parser.error("--pid (positive native PID) and --output are required")
    if not math.isfinite(args.duration) or not 0.1 <= args.duration <= 600:
        parser.error("duration must be between 0.1 and 600 seconds")
    if not math.isfinite(args.interval) or not 0.05 <= args.interval <= 10:
        parser.error("interval must be between 0.05 and 10 seconds")
    probe = MacProcesses()
    initial = probe.usage(args.pid)
    started = time.monotonic()
    samples = []
    interrupted = False
    print(f"Sampling native PID {args.pid} for {args.duration}s -> {args.output}", flush=True)
    try:
        while True:
            elapsed = time.monotonic() - started
            samples.append(take_sample(probe, args.pid, initial["startAbsoluteTime"], elapsed))
            if samples[-1]["main"] is None or elapsed >= args.duration:
                break
            time.sleep(min(args.interval, max(0, args.duration - (time.monotonic() - started))))
    except KeyboardInterrupt:
        interrupted = True
    verified = [sample for sample in samples if sample["attributionVerified"]]
    report = {
        "schemaVersion": 1,
        "pid": args.pid,
        "executableName": initial["name"],
        "requestedDurationSeconds": args.duration,
        "requestedIntervalSeconds": args.interval,
        "actualDurationSeconds": round(time.monotonic() - started, 3),
        "interrupted": interrupted,
        "verifiedSamples": len(verified),
        "totalSamples": len(samples),
        "allSamplesVerified": bool(samples) and len(verified) == len(samples),
        "sampledPeakTotalRssBytes": max((sample["totalRssBytes"] for sample in verified), default=None),
        "sampledPeakTotalFootprintBytes": max((sample["totalFootprintBytes"] for sample in verified), default=None),
        "actualPeakTotalRssBytes": None,
        "note": "Sampled peaks are lower bounds on the actual peak, which is not measured. Each sample sums sequential per-process observations. RSS may count shared pages multiple times. phys_footprint is the per-process Activity Monitor metric. Missing WebContent or unreadable attributed helpers makes aggregate totals null. No passing memory-budget verdict is inferred.",
        "samples": samples,
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + "\n")
    print(f"Wrote {len(samples)} samples; {len(verified)} with verified attribution", flush=True)


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as error:
        sys.exit(str(error))
