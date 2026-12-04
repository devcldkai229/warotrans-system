#!/usr/bin/env python3
"""The cloud Host must run traffic as the lab does: envs/demo/runtime/system-settings.json against the RealRobot launch
profile (backend/src/WaroTrans.Host/Properties/launchSettings.json). Exit 1 when a lab setting is missing or differs.

    python infrastructure/terraform/scripts/check-system-settings.py
"""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
PROFILE = ROOT / "backend/src/WaroTrans.Host/Properties/launchSettings.json"
CLOUD = ROOT / "infrastructure/terraform/envs/demo/runtime/system-settings.json"
# Machine-specific on the laptop, or given by Terraform / Secrets Manager on AWS.
LOCAL_ONLY = ("ASPNETCORE_", "ConnectionStrings__", "Logging__", "Traffic__SemanticMapDirectory")


def main() -> int:
    lab = json.loads(PROFILE.read_text(encoding="utf-8-sig"))["profiles"]["RealRobot"]["environmentVariables"]
    cloud = json.loads(CLOUD.read_text(encoding="utf-8"))["settings"]
    problems = [f"missing on AWS: {k}={v}" for k, v in lab.items() if not k.startswith(LOCAL_ONLY) and k not in cloud]
    problems += [f"differs: {k} lab={lab[k]} aws={cloud[k]}" for k in lab if k in cloud and str(lab[k]) != str(cloud[k])]
    if cloud.get("Lab__Enabled", "false").lower() != "false":
        problems.append("Lab__Enabled must stay false on AWS (/api/lab needs no sign-in)")
    for p in problems:
        print(p)
    print("system settings: " + ("OK" if not problems else f"{len(problems)} problem(s)"))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
