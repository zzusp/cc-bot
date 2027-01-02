"""Check container init reaps orphaned grandchildren from external tools."""
import os
import pathlib
import subprocess
import sys
import time

# The intermediate process exits without waiting for its child, just as a
# launcher or external CLI may do. PID 1 must reap the adopted child.
pid = int(subprocess.check_output([
    sys.executable, "-c",
    "import os,time; pid=os.fork(); "
    "time.sleep(0.2) if pid == 0 else print(pid, flush=True); os._exit(0)",
], text=True).strip())
proc = pathlib.Path("/proc") / str(pid)
deadline = time.monotonic() + 3
while proc.exists() and time.monotonic() < deadline:
    time.sleep(0.05)
if proc.exists():
    raise SystemExit(f"Orphan process {pid} not reaped by container init")
print("Container init reaped orphan process")
