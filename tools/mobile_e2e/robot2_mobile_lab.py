"""Prepares the warehouse side (as the clerk on the web: containers + receipt voucher) and runs the transport requests
through the MOBILE app's API modules as `staff` (robot2_mobile_run.cjs). RBT-002 only; never to EP-OUTBOUND (people
work there, lab 2026-12-02).

    python tools/mobile_e2e/robot2_mobile_lab.py <staff password>
"""
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, r"E:\programming\my_project\warotrans\tools\traffic_e2e")
import real_two_robot_run as R  # noqa: E402
import real_v030_lab as L  # noqa: E402

HERE = Path(__file__).resolve().parent
OUT = Path(r"C:\Users\User\AppData\Local\Temp\claude\199b83ce03ccbb09\11507af8-837e-4985-949a-f275ad7c9de3\scratchpad")


def body(w, workflow, moves, note, qc=False):
    details = []
    for i, m in enumerate(moves):
        d = {"sequenceNo": i + 1, "containerId": m["container"], "sourceEndpointId": w.eps[m["src"]][0],
             "destinationEndpointId": w.eps[m["dst"]][0]}
        if m.get("srcLoc"):
            d["sourceStorageLocationId"] = w.locs[m["srcLoc"]]
        if m.get("dstLoc"):
            d["destinationStorageLocationId"] = w.locs[m["dstLoc"]]
        details.append(d)
    return {"warehouseId": w.warehouse, "mapVersionId": w.map_id, "workflowId": w.wf[workflow],
            "workflowInputs": {"checkQuality": qc}, "note": note, "details": details}


def barcodes(ids):
    rows = R.sql("select id, barcode from warehouse.containers where id in (%s)" % ",".join(f"'{i}'" for i in ids))
    return {i: b for i, b in rows}


def inbound(w, dests, tag, qc):
    new = R.new_containers(w, len(dests), tag)
    L.voucher_freeing(w, "INBOUND", new, f"mobile E2E {tag}")
    moves = [{"container": c, "src": "EP-INBOUND", "dst": d, "dstLoc": L.loc_of(w, d)} for c, d in zip(new, dests)]
    return {"name": tag, "body": body(w, "INBOUND", moves, f"mobile E2E {tag}", qc), "barcodes": barcodes(new)}


def relocation(w, pairs, tag, used):
    moves = []
    for src, dst in pairs:
        c = L.stored(w, src, 1, used, avoid=dst)[0]
        used.add(c)
        # Where the box really is (stored() lends from another shelf when this one ran out).
        loc = R.sql(f"select sl.code from warehouse.containers c join warehouse.storage_locations sl "
                    f"on sl.id=c.current_storage_location_id where c.id='{c}'")[0][0]
        moves.append({"container": c, "src": w.loc_ep[loc], "srcLoc": loc, "dst": dst, "dstLoc": L.loc_of(w, dst)})
    L.release_vouchers(w, [m["container"] for m in moves], f"mobile E2E {tag}")
    return {"name": tag, "body": body(w, "INTERNAL_RELOCATION", moves, f"mobile E2E {tag}"), "barcodes": barcodes([m["container"] for m in moves])}


def main():
    w = R.World()
    A1, A2, B1, B2 = L.SHELVES
    used = set()
    # Jobs a stopped run left out: followed (and resumed) from the phone first. Args: <staff pw> <supervisor pw> [jobNo...]
    follow = []
    for no in sys.argv[3:]:
        jid = R.sql(f"select id from execution.jobs where job_no='{no}'")[0][0]
        boxes = [r[0] for r in R.sql(f"select container_id from execution.job_containers where job_id='{jid}'")]
        follow.append({"name": f"{no} (continued)", "jobIds": [jid], "barcodes": barcodes(boxes)})
    import os
    if os.environ.get("WARO_MOBILE_CASES") == "stop":
        requests = [
            inbound(w, [A1], "M5a INBOUND 1 box -> A-1 (RBT-002)", qc=False),
            relocation(w, [(B2, A1)], "M5 RELOCATION B-2 -> A-1 (RBT-002), STOP from staff, RESUME robot by technician, Job resumed by staff", used),
        ]
    else:
        requests = [
            inbound(w, [B1], "M3 INBOUND 1 box -> B-1 (RBT-002)", qc=False),
            relocation(w, [(A2, B2)], "M4 RELOCATION A-2 -> B-2 (RBT-002), STOP from staff + RESUME from technician on mobile", used),
        ]
    for r in requests:
        print(">>", r["name"], "|", len(r["body"]["details"]), "box(es)", flush=True)
    plan = {"api": "http://127.0.0.1:5090", "username": "staff", "supervisor": "admin", "robotCode": "RBT-002",
            "follow": follow, "requests": requests, "stopResumeIn": requests[1]["name"]}
    pp, rp = OUT / "mobile_plan.json", OUT / "mobile_result.json"
    pp.write_text(json.dumps(plan), encoding="utf-8")
    # Passwords go to the child process only (environment), never into the plan file.
    import os
    rc = subprocess.call(["node", str(HERE / "robot2_mobile_run.cjs"), str(pp), str(rp)],
                         env={**os.environ, "WARO_MOBILE_PW": sys.argv[1], "WARO_MOBILE_SUP_PW": sys.argv[2]})
    sys.exit(rc)


if __name__ == "__main__":
    main()
