/**
 * 비올라셀 · 제이셀 실시간 매출 API (Google Apps Script) — 집계 전용
 * ==================================================================
 * 비공개 스프레드시트 `단말기 결제내역`(1mzGEddh0OzHHDATOQp0p07X6S8tQ9hCArL4yrmW-C3g)의
 * 월별 탭을 읽어 "집계 숫자만" 돌려줍니다.
 *   · 비올라셀 탭: `26년_12월(비올라셀)`, `12월` …
 *   · 제이셀 탭  : `26년_12월(제이셀)` …
 * 고객명·카드번호·승인번호는 응답에 절대 담지 않습니다.
 *
 * ■ 설치 (한 번만, 스프레드시트 소유 계정으로)
 *   1. `비올라셀 결제내역` 스프레드시트 → 확장 프로그램 → Apps Script
 *   2. 이 파일 내용을 Code.gs 에 모두 붙여넣고 저장(Ctrl+S)
 *   3. 배포 → 새 배포 → 유형 '웹 앱'
 *        - 설명: 비올라셀 실시간 매출
 *        - 다음 사용자로 실행: 나
 *        - 액세스 권한: 모든 사용자
 *      → 배포 → '웹 앱 URL'(…/exec) 복사
 *   4. 상담 데스크(https://rlawndbs95-web.github.io/yoonsflow-/) → 설정 →
 *      '비올라셀 실시간 매출 (Apps Script URL)' 칸에 붙여넣고 저장 → 연결 테스트
 *
 * ■ 배포된 웹 앱 (2026-12-03, 계정 rlawndbs95@gmail.com)
 *   https://script.google.com/macros/s/<배포ID>/exec
 *   · 이 주소는 index.html 의 DEFAULT_VIOLA_URL 에 들어 있습니다.
 *   · 코드를 고친 뒤에는 배포 → 배포 관리 → 수정 → 버전 '새 버전' 으로 다시 배포해야 반영됩니다.
 *
 * ■ API
 *   GET ?action=ping                       → { ok:true, pong:true, sheet, months:[...], clinics:[...] }
 *   GET ?action=summary                    → { ok:true, generatedAt, clinics, months:[ 월별 집계 ... ] }
 *                                            (clinic 생략 시 비올라셀 — 예전 화면과 호환)
 *   GET ?action=summary&clinic=all         → 비올라셀 + 제이셀 월별 집계를 함께
 *   GET ?action=summary&clinic=violacell   → 비올라셀만
 *   GET ?action=summary&clinic=jecel       → 제이셀만
 *   GET ?action=summary&months=2           → 최근 2개월만
 *   GET ?action=summary&month=12월          → 그 달만 (두 지점 모두)
 *   GET ?callback=cb                       → cb({...}); JSONP (CORS 대비)
 *   오류는 HTTP 200 + { ok:false, error:'...' }.
 *
 * ■ 집계 규칙
 *   - 금액: 탭의 결제 행(승인 + 취소)을 그대로 합산 → 부가세 제외 = 합계 ÷ 1.1 (시트 '누적매출'과 같은 기준).
 *     `totalAmountInclVat` 은 부가세를 포함한 합계(원금)입니다.
 *   - 승인건수 / 취소건수·금액은 `구분` 열 기준. byMethod·byDay 도 취소를 차감한 순액.
 *   - recent 는 최근 30건의 일시·수단·구분·금액·상태만(개인정보 없음).
 */

var SPREADSHEET_ID = '1mzGEddh0OzHHDATOQp0p07X6S8tQ9hCArL4yrmW-C3g';
var SHEET_TITLE = '비올라셀 결제내역';
/* 탭 이름: `12월`, `26년_12월(비올라셀)`, `26년_12월(제이셀)` 을 인식합니다. */
var MONTH_TAB_RE = /^(?:([0-9]{2,4})년_?)?([0-9]{1,2})월(?:\((비올라셀|제이셀)\))?$/;
var VAT_DIVISOR = 1.1;
var RECENT_LIMIT = 30;
var CACHE_SECONDS = 55;   /* 화면은 60초마다 새로고침 — 시트를 1분에 한 번만 읽습니다 */

/* 지점(브랜드) */
var CLINICS = [
  { key: 'violacell', label: '비올라셀' },
  { key: 'jecel', label: '제이셀' }
];
var CLINIC_ORDER = ['violacell', 'jecel'];
function clinicLabel_(key) {
  for (var i = 0; i < CLINICS.length; i++) if (CLINICS[i].key === key) return CLINICS[i].label;
  return key;
}

/* 결제수단 대분류 */
var PAY_KEYS = ['알리페이', '위챗페이', '카카오페이', '네이버페이', '삼성페이', '애플페이', '페이코'];
var APP_KEYS = ['바비톡', '강남언니', '여신티켓', '뷰티톡', '미모'];
var CASH_KEYS = ['현금영수증', '현금'];
var CAT_LABEL = { card: '카드', pay: '페이', cash: '현금(영수증)', app: '어플', etc: '기타' };
var CAT_ORDER = ['card', 'pay', 'cash', 'app', 'etc'];
var ITEM_ORDER = {
  card: ['신한', '현대', '외환', 'KB국민', '비씨', '우리', '롯데', '삼성', '하나', 'NH농협'],
  pay: ['알리페이', '위챗페이', '카카오페이', '네이버페이', '삼성페이'],
  app: ['바비톡', '강남언니', '여신티켓'],
  cash: [],
  etc: []
};
var HEADER_NAMES = ['결제일시', '결제수단', '금액', '구분', '카드번호/가맹점', '승인번호'];

/* ============================ 진입점 ============================ */

function doGet(e) {
  var params = (e && e.parameter) || {};
  var payload;
  /* 접근 토큰: 스크립트 속성 API_TOKEN 이 설정돼 있으면 토큰이 맞을 때만 응답합니다. */
  var need = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
  if (need && String(params.token || '') !== need) {
    return respond_({ ok: false, error: '인증이 필요합니다. 설정의 접근 토큰을 확인해 주세요.' }, params.callback);
  }
  try {
    var action = String(params.action || 'summary').toLowerCase();
    if (action === 'ping') {
      payload = ping_();
    } else if (action === 'summary') {
      payload = summary_(params);
    } else {
      payload = { ok: false, error: '알 수 없는 action 입니다: ' + action };
    }
  } catch (err) {
    payload = { ok: false, error: errorText_(err) };
  }
  return respond_(payload, params.callback);
}

function ping_() {
  var tabs = monthTabs_();
  var byClinic = {};
  CLINIC_ORDER.forEach(function (key) { byClinic[key] = []; });
  tabs.forEach(function (t) { if (byClinic[t.clinic]) byClinic[t.clinic].push(t.month); });
  return {
    ok: true,
    pong: true,
    sheet: SHEET_TITLE,
    months: byClinic['violacell'] || [],
    clinics: CLINICS,
    byClinic: byClinic,
    at: nowIso_()
  };
}

/* ============================ 요약 ============================ */

function clinicFilter_(params) {
  var raw = String(params.clinic || '').trim().toLowerCase();
  if (!raw) return 'violacell';            /* 예전 화면(파라미터 없음)과 호환 */
  if (raw === 'all' || raw === '전체') return 'all';
  for (var i = 0; i < CLINICS.length; i++) {
    if (raw === CLINICS[i].key || raw === CLINICS[i].label) return CLINICS[i].key;
  }
  return 'violacell';
}

function summary_(params) {
  var only = String(params.month || '').trim();
  var limit = Number(params.months || 0) || 3;
  var filter = clinicFilter_(params);
  var cacheKey = 'vcsum2_' + filter + '_' + (only || 'all') + '_' + limit;
  var cache = safeCache_();
  if (cache) {
    var hit = cache.get(cacheKey);
    if (hit) return JSON.parse(hit);
  }

  var tabs = monthTabs_();
  if (!tabs.length) throw new Error('월별 탭(`12월` 또는 `26년_12월(비올라셀)` 형식)을 찾지 못했습니다.');
  if (filter !== 'all') {
    tabs = tabs.filter(function (t) { return t.clinic === filter; });
  }
  if (!tabs.length) {
    throw new Error('요청한 지점의 월별 탭이 없습니다: ' + clinicLabel_(filter));
  }

  if (only) {
    tabs = tabs.filter(function (t) { return t.key === only || t.month === only || t.label === only; });
    if (!tabs.length) throw new Error('요청한 달 탭이 없습니다: ' + only);
  } else {
    /* 최근 limit 개월만 (달 단위로 잘라 두 지점을 같은 기간으로 맞춥니다) */
    var keys = [];
    tabs.forEach(function (t) { if (keys.indexOf(t.key) < 0) keys.push(t.key); });
    var keep = keys.slice(0, limit);
    tabs = tabs.filter(function (t) { return keep.indexOf(t.key) >= 0; });
  }

  var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  var months = tabs.map(function (t) { return readMonth_(ss, t); });
  var payload = {
    ok: true,
    sheet: SHEET_TITLE,
    generatedAt: nowIso_(),
    clinic: filter,
    clinics: CLINICS,
    months: months,
    privacy: '고객명·카드번호·승인번호는 응답에 포함하지 않습니다.'
  };
  if (cache) {
    try { cache.put(cacheKey, JSON.stringify(payload), CACHE_SECONDS); } catch (err) { /* 캐시 실패는 무시 */ }
  }
  return payload;
}

/** 월 탭을 지점·최신 달 기준으로 정렬해 돌려줍니다.
 *  `제이셀` 처럼 지점이 적힌 탭은 숨김 여부와 상관없이 읽고, 이름에 지점이 없는 탭은 숨김이면 건너뜁니다. */
function monthTabs_() {
  var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  var out = [];
  ss.getSheets().forEach(function (sh) {
    var name = String(sh.getName()).replace(/\s+/g, '');
    var m = name.match(MONTH_TAB_RE);
    if (!m) return;
    var n = Number(m[2]);
    if (!(n >= 1 && n <= 12)) return;
    var mark = m[3] || '';
    var clinic = (mark === '제이셀') ? 'jecel' : 'violacell';
    var labeled = !!mark;
    if (!labeled) {
      try { if (sh.isSheetHidden && sh.isSheetHidden()) return; } catch (err) { /* 숨김 확인 불가 시 통과 */ }
    }
    var year = m[1] ? Number(m[1]) : 0;
    if (year && year < 100) year += 2000;
    out.push({
      sheet: sh,
      key: (year || 0) + '-' + pad2_(n),
      month: n + '월',
      label: year ? (year % 100) + '년 ' + n + '월' : n + '월',
      num: n,
      year: year,
      clinic: clinic,
      labeled: labeled
    });
  });
  out.sort(function (a, b) {
    if (a.year !== b.year) return b.year - a.year;
    if (a.num !== b.num) return b.num - a.num;
    var ca = CLINIC_ORDER.indexOf(a.clinic), cb = CLINIC_ORDER.indexOf(b.clinic);
    if (ca !== cb) return ca - cb;
    return (b.labeled ? 1 : 0) - (a.labeled ? 1 : 0);
  });
  var seen = {};
  return out.filter(function (t) {
    var dedupe = t.clinic + '|' + t.key;
    if (seen[dedupe]) return false;
    seen[dedupe] = true;
    return true;
  });
}

/** 한 달 탭 → 집계 객체 (개인정보 없음) */
function readMonth_(ss, tab) {
  var sh = tab.sheet;
  var lastRow = sh.getLastRow();
  var lastCol = Math.max(sh.getLastColumn(), 7);
  var probe = lastRow >= 1
    ? sh.getRange(1, 1, Math.min(lastRow, 12), lastCol).getDisplayValues()
    : [];

  /* 머리글 행(`결제일시`) 자동 감지 + 열 위치 확인 */
  var headerRow = -1;
  var col = null;
  for (var i = 0; i < probe.length; i++) {
    var row = probe[i] || [];
    var map = {};
    for (var c = 0; c < row.length; c++) {
      var h = String(row[c] || '').replace(/\s+/g, '');
      if (!h) continue;
      for (var k = 0; k < HEADER_NAMES.length; k++) {
        if (map[HEADER_NAMES[k]] != null) continue;
        if (h.indexOf(HEADER_NAMES[k].replace(/\s+/g, '')) === 0) map[HEADER_NAMES[k]] = c;
      }
    }
    if (map['결제일시'] != null && map['금액'] != null) { headerRow = i; col = map; break; }
  }
  if (headerRow < 0) {
    throw new Error('`' + tab.month + '` 탭에서 `결제일시` 머리글을 찾지 못했습니다.');
  }

  /* 결제 행만 B~G 범위로 읽습니다 (요약 칸·빈 행 제외) */
  var maxCol = 0;
  Object.keys(col).forEach(function (name) { maxCol = Math.max(maxCol, col[name]); });
  var bodyStart = headerRow + 2;            /* 1-based, 머리글 바로 다음 행 */
  var bodyRows = lastRow - bodyStart + 1;
  var values = bodyRows > 0
    ? sh.getRange(bodyStart, 1, bodyRows, maxCol + 1).getDisplayValues()
    : [];

  var recs = [];
  for (var r = 0; r < values.length; r++) {
    var line = values[r] || [];
    var parsed = parseDate_(line[col['결제일시']]);
    if (!parsed.date) continue;
    var method = String(line[col['결제수단']] || '').replace(/\s+/g, '');
    var amount = toNum_(line[col['금액']]);
    if (!method && !amount) continue;
    var statusText = String(line[col['구분']] || '').trim();
    var status = (statusText.indexOf('취소') >= 0 || amount < 0) ? '취소' : '승인';
    var cat = classify_(method);
    recs.push({
      date: parsed.date, time: parsed.time, method: method || '기타',
      cat: cat, amount: status === '취소' ? -Math.abs(amount) : amount, status: status
    });
  }

  var approved = 0, approvedCount = 0;
  var cancelAmount = 0, cancelCount = 0;
  var net = 0;
  var byCat = {}, byDay = {};

  recs.forEach(function (x) {
    net += x.amount;
    if (x.status === '승인') { approved += x.amount; approvedCount++; }
    else { cancelAmount += x.amount; cancelCount++; }

    var c = byCat[x.cat] || (byCat[x.cat] = { amount: 0, count: 0, cancelAmount: 0, items: {} });
    c.amount += x.amount;
    if (x.status === '승인') c.count++; else c.cancelAmount += x.amount;
    var it = c.items[x.method] || (c.items[x.method] = { amount: 0, count: 0, cancelAmount: 0 });
    it.amount += x.amount;
    if (x.status === '승인') it.count++; else it.cancelAmount += x.amount;

    var d = byDay[x.date] || (byDay[x.date] = { amount: 0, count: 0, cancelAmount: 0 });
    d.amount += x.amount;
    if (x.status === '승인') d.count++; else d.cancelAmount += x.amount;
  });

  var byMethod = CAT_ORDER.filter(function (cat) { return byCat[cat]; }).map(function (cat) {
    var c = byCat[cat];
    return {
      cat: cat,
      label: CAT_LABEL[cat],
      amount: vat_(c.amount),
      count: c.count,
      cancelAmount: vat_(c.cancelAmount),
      items: orderedItems_(cat, c.items)
    };
  });

  var dayKeys = Object.keys(byDay).sort();
  var days = dayKeys.map(function (key) {
    var d = byDay[key];
    return { date: key, amount: vat_(d.amount), count: d.count, cancelAmount: vat_(d.cancelAmount) };
  });

  var latest = dayKeys.length ? dayKeys[dayKeys.length - 1] : '';
  var today = latest ? byDay[latest] : { amount: 0, count: 0 };

  var recent = recs.slice(-RECENT_LIMIT).reverse().map(function (x) {
    return {
      date: x.date, time: x.time, method: x.method,
      category: CAT_LABEL[x.cat], amount: x.amount, status: x.status
    };
  });

  return {
    clinic: tab.clinic,
    clinicLabel: clinicLabel_(tab.clinic),
    month: tab.month,
    monthKey: tab.key,
    monthLabel: tab.label,
    totalAmount: vat_(net),
    totalAmountInclVat: Math.round(net),
    approvedAmountVat: Math.round(approved),
    approvedCount: approvedCount,
    cancelCount: cancelCount,
    cancelAmount: vat_(cancelAmount),
    cancelAmountVat: Math.round(cancelAmount),
    todayDate: latest,
    todayAmount: vat_(today.amount),
    todayAmountInclVat: Math.round(today.amount),
    todayCount: today.count,
    byMethod: byMethod,
    byDay: days,
    recent: recent,
    rows: recs.length,
    firstDate: dayKeys.length ? dayKeys[0] : '',
    lastDate: latest
  };
}

function orderedItems_(cat, items) {
  var pref = ITEM_ORDER[cat] || [];
  var list = Object.keys(items).map(function (name) {
    var v = items[name];
    return { name: name, amount: v.amount, count: v.count, cancelAmount: v.cancelAmount };
  }).filter(function (x) { return x.amount || x.count; });
  list.sort(function (a, b) {
    var ia = prefIndex_(pref, a.name), ib = prefIndex_(pref, b.name);
    if (ia !== ib) return ia - ib;
    return b.amount - a.amount;
  });
  return list.map(function (x) {
    return { name: x.name, amount: vat_(x.amount), count: x.count, cancelAmount: vat_(x.cancelAmount) };
  });
}

function prefIndex_(pref, name) {
  for (var i = 0; i < pref.length; i++) {
    if (name.indexOf(pref[i]) >= 0 || pref[i].indexOf(name) >= 0) return i;
  }
  return 99;
}

function classify_(method) {
  var m = String(method || '');
  if (!m) return 'etc';
  for (var i = 0; i < CASH_KEYS.length; i++) if (m.indexOf(CASH_KEYS[i]) >= 0) return 'cash';
  for (var j = 0; j < PAY_KEYS.length; j++) if (m.indexOf(PAY_KEYS[j]) >= 0) return 'pay';
  for (var k = 0; k < APP_KEYS.length; k++) if (m.indexOf(APP_KEYS[k]) >= 0) return 'app';
  return 'card';
}

/* ============================ 값 다루기 ============================ */

function parseDate_(v) {
  var s = String(v == null ? '' : v).trim();
  if (!s) return { date: '', time: '' };
  var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    var date = m[1] + '-' + pad2_(m[2]) + '-' + pad2_(m[3]);
    var time = m[4] == null ? '' : pad2_(m[4]) + ':' + pad2_(m[5]);
    return { date: date, time: time };
  }
  var d = new Date(s);
  if (!isNaN(d.getTime())) {
    return {
      date: Utilities.formatDate(d, 'Asia/Seoul', 'yyyy-MM-dd'),
      time: Utilities.formatDate(d, 'Asia/Seoul', 'HH:mm')
    };
  }
  return { date: '', time: '' };
}

function pad2_(v) {
  var s = String(v == null ? '' : v).replace(/[^0-9]/g, '');
  return s.length < 2 ? '0' + s : s;
}

function toNum_(v) {
  var s = String(v == null ? '' : v).replace(/[,\s원₩]/g, '');
  if (!s || s === '-') return 0;
  var n = parseFloat(s);
  return isFinite(n) ? n : 0;
}

function vat_(n) {
  return Math.round((Number(n) || 0) / VAT_DIVISOR);
}

function nowIso_() {
  return Utilities.formatDate(new Date(), 'Asia/Seoul', "yyyy-MM-dd'T'HH:mm:ssXXX");
}

function safeCache_() {
  try { return CacheService.getScriptCache(); } catch (err) { return null; }
}

/* ============================ 응답 ============================ */

function respond_(payload, callback) {
  var json = JSON.stringify(payload);
  if (callback) {
    var fn = String(callback).replace(/[^A-Za-z0-9_$.]/g, '');
    if (fn) {
      return ContentService.createTextOutput(fn + '(' + json + ');')
        .setMimeType(ContentService.MimeType.JAVASCRIPT);
    }
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}

function errorText_(err) {
  return String((err && err.message) || err || '알 수 없는 오류');
}

/* ============================ 편의 ============================ */

/** 편집기에서 한 번 실행하면 탭·기간·집계 결과를 로그로 보여 줍니다. (개인정보는 찍지 않습니다) */
function checkViolacell() {
  var res = summary_({ months: 3, clinic: 'all' });
  Logger.log('시트: %s / 지점: %s', SHEET_TITLE, res.months.map(function (m) {
    return m.clinicLabel + ' ' + m.monthLabel;
  }).join(', '));
  res.months.forEach(function (m) {
    Logger.log('%s %s: 누적 %s원(VAT제외) / %s원(VAT포함) · 승인 %s건 · 취소 %s건 %s원 · 기간 %s~%s',
      m.clinicLabel, m.monthLabel, m.totalAmount, m.totalAmountInclVat,
      m.approvedCount, m.cancelCount, m.cancelAmountVat, m.firstDate, m.lastDate);
  });
  Logger.log('배포 → 배포 관리 → 수정 → 버전 "새 버전" 으로 다시 배포해야 반영됩니다.');
  return res.months.length;
}
