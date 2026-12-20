/**
 * 통화 이벤트 수신 · 조회 API (Google Apps Script) — CTI 입구
 * ============================================================
 * KT 통화매니저/070(또는 상용 CTI)이 "전화 수신·종료" 때 이 주소로 POST 하면
 * `통화기록` 시트에 한 줄씩 쌓고, 상담 데스크가 GET 으로 읽어 수신 팝업·통화 분석을 보여줍니다.
 *
 * 설치: 새 Google 시트 → 확장 프로그램 → Apps Script → 이 파일 붙여넣기 → 저장
 *       → 프로젝트 설정 → 스크립트 속성 API_TOKEN 추가(필수, 길고 무작위로)
 *       → 배포 → 새 배포 → 웹 앱 (실행: 나 / 액세스: 모든 사용자) → /exec 주소 복사
 *
 * 보내는 쪽(POST, JSON) 예:
 *   수신 시작:  {"token":"…","event":"ring","direction":"in","phone":"01012345678","agent":"천서희","ext":"201"}
 *   통화 종료:  {"token":"…","event":"end","direction":"in","phone":"01012345678","agent":"천서희",
 *                "started_at":"2026-12-21T10:03:00+09:00","duration_sec":185,"result":"answered"}
 *   (result: answered | missed.  토큰은 본문 대신 주소 뒤 ?token=… 으로 줘도 됩니다.)
 *
 * 읽기(GET): ?action=ping | ?action=list&limit=500&token=…   (&callback=cb → JSONP)
 */
var SHEET_NAME = '통화기록';
var COLS = ['id', 'ts', 'event', 'direction', 'phone', 'agent', 'ext', 'duration_sec', 'result'];

function doPost(e) {
  var params = (e && e.parameter) || {};
  var body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (x) { body = {}; }
  Object.keys(params).forEach(function (k) { if (body[k] == null) body[k] = params[k]; });
  if (!authOk_(body.token)) return json_({ ok: false, error: '인증이 필요합니다.' });

  var ev = String(body.event || body.type || 'end').toLowerCase();
  if (['ring', 'answer', 'end', 'missed'].indexOf(ev) < 0) ev = 'end';
  var dirRaw = String(body.direction || body.dir || 'in').toLowerCase();
  var dir = /out|발신/.test(dirRaw) ? 'out' : 'in';
  var result = String(body.result || (ev === 'missed' ? 'missed' : '')).toLowerCase();
  if (ev === 'missed') ev = 'end';
  var row = [
    Utilities.getUuid(),
    String(body.started_at || body.ts || new Date().toISOString()),
    ev, dir,
    String(body.phone || body.caller || body.from || body.number || body.ani || '').replace(/[^0-9]/g, ''),
    String(body.agent || ''), String(body.ext || ''),
    String(Number(body.duration_sec || body.duration || 0) || 0),
    result
  ];
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sh = sheet_();
    var r = sh.getLastRow() + 1;
    var rng = sh.getRange(r, 1, 1, COLS.length);
    rng.setNumberFormat('@');
    rng.setValues([row]);
  } finally { lock.releaseLock(); }
  return json_({ ok: true });
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (!authOk_(p.token)) return respond_({ ok: false, error: '인증이 필요합니다.' }, p.callback);
  var action = String(p.action || 'list').toLowerCase();
  if (action === 'ping') return respond_({ ok: true, pong: true, sheet: SHEET_NAME }, p.callback);
  var limit = Math.min(Number(p.limit) || 500, 2000);
  var sh = sheet_();
  var last = sh.getLastRow();
  var n = Math.max(0, Math.min(limit, last - 1));
  var rows = n ? sh.getRange(last - n + 1, 1, n, COLS.length).getValues() : [];
  var events = rows.map(function (r) {
    var o = {};
    COLS.forEach(function (c, i) { o[c] = String(r[i]); });
    o.duration_sec = Number(o.duration_sec) || 0;
    return o;
  });
  return respond_({ ok: true, events: events, at: new Date().toISOString() }, p.callback);
}

function authOk_(given) {
  var need = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  return !!need && String(given || '') === need;   /* 토큰 미설정 시 모든 요청 거부(안전 기본값) */
}
function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.getRange(1, 1, 1, COLS.length).setValues([COLS]);
    sh.setFrozenRows(1);
  }
  return sh;
}
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function respond_(o, cb) {
  var s = JSON.stringify(o);
  var fn = cb ? String(cb).replace(/[^A-Za-z0-9_$.]/g, '') : '';
  return fn ? ContentService.createTextOutput(fn + '(' + s + ');').setMimeType(ContentService.MimeType.JAVASCRIPT) : json_(o);
}
