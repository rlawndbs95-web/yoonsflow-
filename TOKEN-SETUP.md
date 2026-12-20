# 접근 토큰 설정 (5분)

화면(index.html)에는 토큰 입력칸이 추가되었습니다. 서버(Apps Script) 쪽에서 아래를 하면 보호가 켜집니다.

## 1. 비올라셀 매출 (ViolacellSales.gs)
1. 이 폴더의 `ViolacellSales.gs`로 교체 저장
2. Apps Script → 프로젝트 설정(톱니) → 스크립트 속성 → `API_TOKEN` = 길고 무작위인 문자열 추가
3. 배포 → 배포 관리 → 수정 → 새 버전으로 재배포

## 2. 상담 접수 공유DB (Code.gs) — 이 파일은 받지 못해 직접 넣어야 합니다
`doGet(e)` 와 `doPost(e)` 맨 앞에 추가:

```js
var NEED = PropertiesService.getScriptProperties().getProperty('API_TOKEN');
// doGet 안:  var given = (e.parameter || {}).token || '';
// doPost 안: var given = ''; try { given = JSON.parse(e.postData.contents).token || ''; } catch (x) {}
if (NEED && given !== NEED) {
  return ContentService.createTextOutput(JSON.stringify({ ok: false, error: '인증이 필요합니다.' }))
    .setMimeType(ContentService.MimeType.JSON);
}
```
(JSONP `callback` 응답을 쓰고 있다면 doGet에서는 기존 respond 함수로 감싸 주세요.)

## 3. 화면
설정 → 접근 토큰에 같은 값을 입력하고 저장. 토큰은 각 PC 브라우저에만 저장됩니다.

## 4. 권장
- 토큰 설정 후 기존 `/exec` 주소로 이미 유출됐을 수 있으니, 새 배포를 만들어 주소를 바꾸세요.
- 저장소를 private으로 전환하세요(GitHub Pages는 유료 플랜에서 private 가능, 아니면 Netlify/Cloudflare Pages 사용).
