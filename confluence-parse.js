// Confluence QE Schedule 캘린더 이벤트의 텍스트 필드를 대시보드 필드로 옮기는 파싱 순수 함수 모음

// 인증종류 — 제목의 첫 번째 대괄호 값 (대소문자 무시)
const CERT_TYPES = {
  xts: 'Google xTS',
  nts: 'Netflix NTS',
  avts: 'Amazon AVTS',
  atvs: 'Amazon AVTS', // 팀 제목에 자주 나오는 오타. AVTS 로 받는다 (2026-10-25 사용자 결정)
  yts: 'YouTube YTS',
};

// Test type — 대시보드 드롭다운과 같은 4종
const TEST_TYPES = ['IR', 'LR', 'MR', '파생'];

// Test 목적 — 대시보드 드롭다운 6종 + 지시서 예시에 나온 축약 표기(Pre, Pre-test)
const TEST_PURPOSES = {
  '3pl': '3PL',
  official: 'Official',
  pre: 'Pre-Test',
  'pre-test': 'Pre-Test',
  pretest: 'Pre-Test',
  양산: '양산',
  self: 'self',
  mr: 'MR',
};

// '>' 뒤 상태 문자열 → 대시보드의 (상태, 판정) 한 쌍.
// 제목은 사람이 자유 입력하므로 지시서 예시의 영문 표기와 대시보드 자체 한글 라벨을 함께 받는다.
const STATUSES = {
  passed: { status: '완료', verdict: 'Pass' },
  pass: { status: '완료', verdict: 'Pass' },
  failed: { status: '완료', verdict: 'Fail' },
  fail: { status: '완료', verdict: 'Fail' },
  'in-progress': { status: '진행중', verdict: '' },
  inprogress: { status: '진행중', verdict: '' },
  dropped: { status: '아카이브', verdict: 'Drop' },
  drop: { status: '아카이브', verdict: 'Drop' },
  예약확정: { status: '예약확정', verdict: '' },
  진행중: { status: '진행중', verdict: '' },
  완료: { status: '완료', verdict: '' },
  보류: { status: '보류', verdict: '' },
  // '중단' 상태는 2026-10-26 '아카이브' 로 바뀌었다. 예전 표기로 쓴 제목도 받는다.
  중단: { status: '아카이브', verdict: 'Drop' },
  아카이브: { status: '아카이브', verdict: '' },
};

const norm = (s) => String(s ?? '').trim();
const key = (s) => norm(s).toLowerCase();
const pad2 = (n) => String(n).padStart(2, '0');

// 제목 앞머리에 붙어 있는 [..] 토큰을 순서대로 떼어 낸다.
function splitBrackets(title) {
  const tags = [];
  let rest = norm(title);
  let m;
  while ((m = rest.match(/^\[([^\]]*)\]\s*/))) {
    tags.push(m[1].trim());
    rest = rest.slice(m[0].length);
  }
  return { tags, rest };
}

// 회차 표기 — 1st / 2nd / 3차 / 4 를 모두 숫자만 남긴다.
const ROUND = /^(\d{1,2})\s*(?:st|nd|rd|th|차)?$/i;

// FW 버전 — v1.01.18 · v002.018.000. 점을 하나 이상 요구한다.
// 점 없는 'V1'까지 버전으로 보면 `Telenor_KSTB7277 V1` 같은 모델명이 잘린다.
const FW_VERSION = /^v\d+(?:\.\d+)+$/i;

// 모델명 뒤에 붙는, 알아볼 수 있는 값. 모델명은 여기서 끝난다.
// (제목에 모델명이 `NTT DOCOMO_KSTB6175`처럼 공백을 품고 들어오므로 경계가 필요하다)
const isTail = (tk) => FW_VERSION.test(tk) || ROUND.test(tk)
  || TEST_TYPES.some((v) => v.toLowerCase() === key(tk))
  || Object.prototype.hasOwnProperty.call(TEST_PURPOSES, key(tk));

// 영문 낱말뿐인 토큰(rollback · Auto · CVT · Regression). 모델명이 아니라 테스트 설명이다.
// 모델명 조각은 `DOCOMO_KSTB6175`·`U+_UHD4K`처럼 숫자나 기호를 품는다.
const isPlainWord = (tk) => /^[A-Za-z]+$/.test(tk);

// '무엇을'(제목) 한 줄 → 인증종류·Test type·Test 목적·모델명·회차·상태·판정.
// 해석하지 못한 조각은 값을 비우고 warnings에 남긴다 — 조용히 틀린 값을 넣지 않는다.
function parseTitle(title) {
  const warnings = [];
  const out = {
    cert_type: '', test_type: '', test_purpose: '', model_name: '',
    round: '', fw_version: '', status: '', verdict: '', title: norm(title),
  };
  if (!out.title) {
    warnings.push('제목이 비어 있습니다.');
    return { ...out, warnings };
  }

  const { tags, rest } = splitBrackets(out.title);
  if (!tags.length) warnings.push('대괄호 토큰이 없어 인증종류를 알 수 없습니다.');

  // 1. 인증종류 — 첫 번째 대괄호
  if (tags.length) {
    const cert = CERT_TYPES[key(tags[0])];
    if (cert) out.cert_type = cert;
    else warnings.push(`인증종류를 알 수 없습니다: [${tags[0]}]`);
  }

  // 2. Test type / Test 목적 — 두 번째 이후 대괄호. IR/LR/파생이면 type, 3PL·Official 등이면 목적.
  //    MR만 양쪽 목록에 다 있다. 판단을 미뤘다가 마지막에 붙인다 —
  //    `[xTS][MR][3PL]`처럼 목적을 채우는 다른 대괄호가 있으면 MR은 Test type,
  //    `[xTS][MR]`처럼 MR뿐이면 Test 목적이다. 팀이 대시보드에 `Test 목적 = MR`로 적는다
  //    (2026-09-21 사용자 결정. 먼저 오는 칸이 가져가던 기존 방식은 목적을 (미지정)으로 남겨
  //    수기 의뢰와 같은 건인데도 다른 행으로 갈리게 했다).
  const ambiguous = [];
  const unknownTags = [];
  for (const tag of tags.slice(1)) {
    if (key(tag) === 'mr') { ambiguous.push(tag); continue; }
    const t = TEST_TYPES.find((v) => v.toLowerCase() === key(tag));
    if (t && !out.test_type) { out.test_type = t; continue; }
    const p = TEST_PURPOSES[key(tag)];
    if (p && !out.test_purpose) { out.test_purpose = p; continue; }
    unknownTags.push(tag);   // 모델명일 수 있어 경고는 3단계 뒤로 미룬다
  }
  for (const tag of ambiguous) {
    if (!out.test_purpose) out.test_purpose = 'MR';
    else if (!out.test_type) out.test_type = 'MR';
    else warnings.push(`분류하지 못한 대괄호 값: [${tag}]`);
  }

  // 3. 모델명·회차 — '>' 앞. 지시서 예시 1처럼 짝 없는 ']'가 섞여 있어도 떼어 낸다.
  const gt = rest.indexOf('>');
  const left = (gt >= 0 ? rest.slice(0, gt) : rest).replace(/[[\]]/g, ' ').trim();
  const statusRaw = gt >= 0 ? rest.slice(gt + 1).trim() : '';
  if (gt < 0) warnings.push("'>' 구분자가 없어 진행·결과를 알 수 없습니다.");

  const tokens = left.split(/\s+/).filter(Boolean);
  // 모델명이 대괄호 안에 들어간 제목 — `[NTS][Netflix_KSTB6277][ATV16][Ninja13] 1st >`.
  // 대괄호 밖이 비었거나 차수·버전 같은 꼬리로 시작하면, 분류 못한 대괄호 중 숫자를 품은 첫 값을 모델명으로 쓴다.
  // 대괄호 밖에 모델명이 있으면 그쪽이 우선이다 (기존 제목의 해석을 바꾸지 않는다).
  if (!tokens.length || isTail(tokens[0])) {
    const at = unknownTags.findIndex((tg) => /\d/.test(tg));
    if (at >= 0) out.model_name = unknownTags.splice(at, 1)[0];
  }
  for (const tag of unknownTags) warnings.push(`분류하지 못한 대괄호 값: [${tag}]`);

  if (!tokens.length) {
    if (!out.model_name) warnings.push('모델명을 찾지 못했습니다.');
  } else {
    // 모델명 — 제목에 쓰인 그대로 잡는다. `NTT DOCOMO_KSTB6175`처럼 공백을 품은 것이 있어
    // 뒤 토큰도 붙이되, `rollback`·`Auto`·`CVT`처럼 영문 낱말뿐인 토큰에서 끊는다.
    // 모델명 조각은 대개 숫자나 `_`·`+`·`/`를 품는다(2026-09-18 실제 제목 61건으로 확인).
    // 모델명을 대괄호에서 이미 얻었으면 대괄호 밖은 전부 꼬리다.
    let i = 0;
    if (!out.model_name) {
      i = 1;
      while (i < tokens.length && !isTail(tokens[i]) && !isPlainWord(tokens[i])) i += 1;
      out.model_name = tokens.slice(0, i).join(' ');
    }

    // 나머지는 알아볼 수 있는 칸만 채운다. 대괄호에서 이미 채운 칸은 덮지 않는다(대괄호가 우선).
    // 분류되지 않는 조각은 조용히 건너뛴다 — 제목 뒷부분은 자유 입력이라 경고로 남길 값이 아니다.
    const tailMr = [];
    for (const tk of tokens.slice(i)) {
      const r = tk.match(ROUND);
      if (r && !out.round) { out.round = String(Number(r[1])); continue; }
      if (FW_VERSION.test(tk) && !out.fw_version) { out.fw_version = tk; continue; }
      if (key(tk) === 'mr') { tailMr.push(tk); continue; }   // 대괄호와 같은 규칙으로 미뤄 둔다
      const t = TEST_TYPES.find((v) => v.toLowerCase() === key(tk));
      if (t && !out.test_type) { out.test_type = t; continue; }
      const p = TEST_PURPOSES[key(tk)];
      if (p && !out.test_purpose) { out.test_purpose = p; }
    }
    for (const _ of tailMr) {
      if (!out.test_purpose) out.test_purpose = 'MR';
      else if (!out.test_type) out.test_type = 'MR';
    }
  }

  // 4. 진행·결과 — '>' 뒤
  if (statusRaw) {
    const s = STATUSES[key(statusRaw)];
    if (s) { out.status = s.status; out.verdict = s.verdict; }
    else warnings.push(`상태를 알 수 없습니다: ${statusRaw}`);
  } else if (gt >= 0) {
    warnings.push("'>' 뒤 상태 문자열이 비어 있습니다.");
  }

  return { ...out, warnings };
}

// '누구와' — 'Haechan.lee 이해찬 (haechan)' 처럼 영문 ID·한글 성명·괄호 ID가 섞여 온다.
// 대시보드 담당 테스터 칸은 한글 성명을 쓰므로 그것을 우선하고, 없으면 괄호 ID·첫 토큰으로 내려간다.
function parsePerson(text) {
  const s = norm(text);
  if (!s) return { name: '', warnings: ['담당자 필드가 비어 있습니다.'] };
  const ko = s.match(/[가-힣]{2,5}/);
  if (ko) return { name: ko[0], warnings: [] };
  const paren = s.match(/\(([^)]+)\)/);
  if (paren) {
    const name = paren[1].trim();
    return { name, warnings: [`한글 성명이 없어 ID를 사용합니다: ${name}`] };
  }
  const first = s.split(/\s+/)[0];
  return { name: first, warnings: [`한글 성명이 없어 첫 토큰을 사용합니다: ${first}`] };
}

// 시작·종료·생성일자 — '2026. 9. 7.' 와 ISO 문자열을 모두 'YYYY-MM-DD'로 맞춘다.
// 시각·타임존이 붙은 ISO는 Date로 돌려 로컬(KST) 날짜를 쓴다 — UTC 문자열을 그대로 자르면 하루 밀린다.
function parseDate(text) {
  const s = norm(text);
  if (!s) return { date: '', warnings: [] };
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:/.test(s)) {
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return { date: '', warnings: [`날짜 형식을 알 수 없습니다: ${s}`] };
    return { date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`, warnings: [] };
  }
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return { date: `${iso[1]}-${iso[2]}-${iso[3]}`, warnings: [] };
  const m = s.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  if (!m) return { date: '', warnings: [`날짜 형식을 알 수 없습니다: ${s}`] };
  return { date: `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`, warnings: [] };
}

module.exports = { parseTitle, parsePerson, parseDate, CERT_TYPES, TEST_TYPES, TEST_PURPOSES, STATUSES };
