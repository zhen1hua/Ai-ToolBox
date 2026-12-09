# -*- coding: utf-8 -*-
"""wbipc 连通性探测：读官方本地 endpoint.json → 握手 → 列出可用通道与方法。"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import workbuddy_ipc as wb

ep = wb.discovery_path()
print("discovery:", ep, "exists:", os.path.exists(ep))
with open(ep, "r", encoding="utf-8") as fh:
    meta = json.load(fh)
print("endpoint:", meta.get("endpoint"))

try:
    client = wb.connect(client_id="probe", client_kind="skill")
except Exception as e:
    print("CONNECT_FAIL:", type(e).__name__, e)
    sys.exit(1)

print("pipes:", client.pipes)
for name in client.pipes:
    try:
        pipe = client.get_pipe(name)
        print("pipe[%s] methods=%s" % (name, pipe.methods))
    except Exception as e:
        print("pipe[%s] ERR %s %s" % (name, type(e).__name__, e))
client.close()
print("OK")
