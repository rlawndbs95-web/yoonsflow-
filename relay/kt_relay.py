#!/usr/bin/env python3
"""
KT 통화 이벤트 중계 프로그램 (표준 라이브러리만 사용 · Python 3.8+)

역할: KT 통화매니저 SDK(또는 CTI 연동 모듈)가 준 수신/응답/종료 이벤트를
      CallEvents.gs(Google Apps Script) 로 전달합니다.
      인터넷이 끊기면 queue 파일에 쌓아 두었다가 다시 보냅니다.

구조:  KT SDK 연동부 ──(JSON POST, 이 PC 안에서만)──> kt_relay.py ──> CallEvents.gs ──> 통화기록 시트

설정:  relay_config.json (같은 폴더)
  {
    "endpoint": "https://script.google.com/macros/s/<배포ID>/exec",
    "listen_port": 8765,
    "default_agent": "",
    "queue_file": "relay_queue.jsonl"
  }
토큰은 파일에 적지 말고 환경변수 CALL_TOKEN 으로 넣으세요.
  Windows(PowerShell):  $env:CALL_TOKEN="발급한토큰"; python kt_relay.py

실행:
  python kt_relay.py                       # 대기 모드 (127.0.0.1:포트 에서 이벤트 수신)
  python kt_relay.py --test-ring 010-1234-5678 --agent 천서희   # 팝업 시험 발송
  python kt_relay.py --dry-run             # 보내지 않고 화면에만 출력

KT SDK 연동부가 보낼 JSON 예 (POST http://127.0.0.1:8765/event):
  {"event":"ring","direction":"in","phone":"01012345678","ext":"201"}
  {"event":"end","direction":"in","phone":"01012345678","agent":"천서희",
   "started_at":"2026-12-21T10:03:00+09:00","duration_sec":185,"result":"answered"}
event 별칭: incoming/ringing→ring, connected/answered→answer, hangup/disconnect→end,
            missed/noanswer→end(부재중)
"""
import argparse
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
KST = timezone(timedelta(hours=9))
LOCK = threading.Lock()

ALIAS = {
    "incoming": "ring", "ringing": "ring", "ring": "ring", "alert": "ring",
    "connected": "answer", "answered": "answer", "answer": "answer",
    "hangup": "end", "disconnect": "end", "disconnected": "end", "end": "end",
    "missed": "missed", "noanswer": "missed", "no_answer": "missed",
}


def load_config(path):
    cfg = {"endpoint": "", "listen_port": 8765, "default_agent": "", "queue_file": "relay_queue.jsonl"}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            cfg.update(json.load(f))
    cfg["token"] = os.environ.get("CALL_TOKEN", "")
    qf = cfg["queue_file"]
    cfg["queue_file"] = qf if os.path.isabs(qf) else os.path.join(HERE, qf)
    return cfg


def normalize(raw, default_agent=""):
    """SDK 가 준 이벤트를 CallEvents.gs 가 받는 형태로 맞춥니다."""
    ev = ALIAS.get(str(raw.get("event") or raw.get("type") or "end").strip().lower(), "end")
    result = str(raw.get("result") or "").lower()
    if ev == "missed":
        ev, result = "end", "missed"
    direction = "out" if str(raw.get("direction") or raw.get("dir") or "in").lower() in ("out", "outbound", "발신") else "in"
    phone = "".join(ch for ch in str(raw.get("phone") or raw.get("caller") or raw.get("number") or "") if ch.isdigit())
    out = {
        "event": ev,
        "direction": direction,
        "phone": phone,
        "agent": str(raw.get("agent") or default_agent or ""),
        "ext": str(raw.get("ext") or ""),
        "duration_sec": int(float(raw.get("duration_sec") or raw.get("duration") or 0)),
        "result": result,
        "started_at": str(raw.get("started_at") or raw.get("ts") or datetime.now(KST).isoformat(timespec="seconds")),
    }
    if ev == "end" and not result:
        out["result"] = "answered" if out["duration_sec"] > 0 else "missed"
    return out


def post(cfg, payload, timeout=20):
    """CallEvents.gs 로 한 건 전송. 성공하면 True."""
    if not cfg["endpoint"] or not cfg["token"]:
        raise RuntimeError("endpoint 와 CALL_TOKEN 환경변수를 설정해 주세요.")
    body = json.dumps(dict(payload, token=cfg["token"])).encode("utf-8")
    req = urllib.request.Request(cfg["endpoint"], data=body, method="POST",
                                 headers={"Content-Type": "text/plain;charset=utf-8"})
    # Apps Script 는 실행 후 302 로 결과를 돌려줍니다 (urllib 이 따라가서 결과를 읽습니다).
    with urllib.request.urlopen(req, timeout=timeout) as res:
        text = res.read().decode("utf-8", "replace")
    try:
        data = json.loads(text)
    except ValueError:
        raise RuntimeError("Apps Script 가 JSON 이 아닌 응답을 보냈습니다 (배포 권한 '모든 사용자' 확인).")
    if data.get("ok") is not True:
        raise RuntimeError("거부됨: %s" % data.get("error", "알 수 없음"))
    return True


def enqueue(cfg, payload):
    with LOCK, open(cfg["queue_file"], "a", encoding="utf-8") as f:
        f.write(json.dumps(payload, ensure_ascii=False) + "\n")


def flush(cfg, dry=False):
    """대기열을 순서대로 보냅니다. 실패하면 남겨 두고 다음에 재시도."""
    with LOCK:
        if not os.path.exists(cfg["queue_file"]):
            return 0
        with open(cfg["queue_file"], encoding="utf-8") as f:
            lines = [ln for ln in f.read().splitlines() if ln.strip()]
        read_count = len(lines)
    sent, remain = 0, []
    for i, ln in enumerate(lines):
        try:
            item = json.loads(ln)
            if dry:
                print("[dry-run]", json.dumps(item, ensure_ascii=False))
            else:
                post(cfg, item)
            sent += 1
        except RuntimeError as e:
            if "거부됨" in str(e):  # 토큰 오류 등 재시도해도 소용없는 건 버리고 알립니다
                print("버림:", e, ln[:80], file=sys.stderr)
                sent += 1
            else:
                remain = lines[i:]
                print("전송 보류:", e, file=sys.stderr)
                break
        except (urllib.error.URLError, OSError) as e:
            remain = lines[i:]
            print("네트워크 오류, 나중에 재시도:", e, file=sys.stderr)
            break
    with LOCK:
        # 전송 중 enqueue()로 새로 추가된 줄은 절대 유실되지 않게 보존합니다.
        current_lines = []
        if os.path.exists(cfg["queue_file"]):
            with open(cfg["queue_file"], encoding="utf-8") as f:
                current_lines = [ln for ln in f.read().splitlines() if ln.strip()]
        appended = current_lines[read_count:]
        with open(cfg["queue_file"], "w", encoding="utf-8") as f:
            f.write("".join(r + "\n" for r in remain + appended))
    return sent


def worker(cfg, dry):
    while True:
        try:
            flush(cfg, dry)
        except Exception as e:  # 중계 프로그램이 죽지 않게
            print("worker 오류:", e, file=sys.stderr)
        time.sleep(1.5)


def make_handler(cfg):
    class H(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path.rstrip("/") != "/event":
                self.send_response(404); self.end_headers(); return
            try:
                n = int(self.headers.get("Content-Length") or 0)
                raw = json.loads(self.rfile.read(min(n, 65536)) or b"{}")
                item = normalize(raw, cfg["default_agent"])
                enqueue(cfg, item)
                print(datetime.now(KST).strftime("%H:%M:%S"), item["event"], item["direction"],
                      item["phone"][:3] + "****" + item["phone"][-4:] if len(item["phone"]) >= 8 else "")
                code, body = 200, b'{"ok":true}'
            except Exception as e:
                code, body = 400, json.dumps({"ok": False, "error": str(e)}).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):  # 기본 접속 로그는 끕니다 (번호가 남지 않게)
            pass
    return H


def main():
    ap = argparse.ArgumentParser(description="KT 통화 이벤트 → CallEvents.gs 중계")
    ap.add_argument("--config", default=os.path.join(HERE, "relay_config.json"))
    ap.add_argument("--test-ring", metavar="PHONE", help="수신 팝업 시험용 이벤트 1건을 보냅니다")
    ap.add_argument("--agent", default="")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    cfg = load_config(a.config)

    if a.test_ring:
        item = normalize({"event": "ring", "direction": "in", "phone": a.test_ring, "agent": a.agent}, cfg["default_agent"])
        if a.dry_run:
            print("[dry-run]", json.dumps(item, ensure_ascii=False)); return
        try:
            post(cfg, item)
            print("보냈습니다. 상담 데스크에 최대 30초 안에 팝업이 뜹니다.")
        except Exception as e:
            if "거부됨" in str(e) or "CALL_TOKEN" in str(e):
                print("보내지 못했습니다 (토큰·설정 확인):", e)  # 재시도해도 소용없으니 대기열에 넣지 않음
            else:
                enqueue(cfg, item)
                print("바로 보내지 못해 대기열에 넣었습니다:", e)
            sys.exit(1)
        return

    threading.Thread(target=worker, args=(cfg, a.dry_run), daemon=True).start()
    srv = HTTPServer(("127.0.0.1", int(cfg["listen_port"])), make_handler(cfg))
    print("대기 중: http://127.0.0.1:%s/event  (이 PC 안에서만 접속 가능)" % cfg["listen_port"])
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("종료")


if __name__ == "__main__":
    main()
