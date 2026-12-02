// 의뢰 예약·현황 대시보드 REST API 및 정적 파일 서버
const path = require('path');
const express = require('express');
const repo = require('./db');
const notify = require('./notify');
const backup = require('./backup');
const report = require('./report');
const scheduler = require('./scheduler');
const confluence = require('./confluence-poll');
const resources = require('./resources');
const holidays = require('./holidays');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const STATUSES = ['예약대기', '예약확정', '진행중', '완료', '보류', '아카이브'];
const CERT_TYPES = ['Netflix NTS', 'Google xTS', 'Amazon AVTS', 'YouTube YTS'];
const NOTIFY_ON = ['예약확정', '완료'];   // 이 상태로 바뀔 때 메일 발송

const actorOf = (req) => req.body && req.body.actor;

app.get('/api/requests', (req, res) => {
  res.json(repo.list({
    cert_type: req.query.cert_type,
    status: req.query.status,
    q: req.query.q,
  }));
});

app.get('/api/stats', (req, res) => {
  res.json(repo.stats());
});

// 입력 필드 자동목록용 선택지 (모델명·Test 목적: 한 번이라도 입력된 값 전체)
app.get('/api/options', (req, res) => {
  res.json({ models: repo.modelNames(), testPurposes: repo.testPurposes() });
});

// 인증 통계 조회 조건(from·to·model)을 검사한다. 잘못되면 { error }, 아니면 { range, models }.
// range가 null이면 전체 기간, models가 빈 배열이면 전체 단말이다. model은 ?model=A&model=B 처럼 여러 번 줄 수 있다.
function certStatsQuery(q) {
  const { from, to } = q;
  if ((from && !to) || (!from && to)) return { error: 'from과 to는 함께 지정해야 합니다.' };
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  if ((from && !ymd.test(from)) || (to && !ymd.test(to))) return { error: '날짜는 YYYY-MM-DD 형식이어야 합니다.' };
  if (from && from > to) return { error: '시작일이 종료일보다 늦습니다.' };
  const models = [].concat(q.model || []).map((m) => String(m).trim()).filter(Boolean);
  // 인증종류·결과·Test 목적·구분(국내/해외)은 값 하나씩. 비면 조건 없음.
  const one = (v) => String([].concat(v || '')[0] || '').trim();
  const filters = { cert_type: one(q.cert_type), verdict: one(q.verdict), purpose: one(q.purpose), region: one(q.region) };
  if (filters.verdict && !['Pass', 'Fail'].includes(filters.verdict)) return { error: '결과는 Pass 또는 Fail이어야 합니다.' };
  if (filters.region && !repo.regions.includes(filters.region)) return { error: '구분은 국내 또는 해외여야 합니다.' };
  return { range: from && to ? { from, to } : null, models, filters };
}

// 모델(프로젝트)별 인증 통계. from·to를 함께 주면 해당 기간에 진행된 건만, model을 주면 그 단말들만 집계
app.get('/api/cert-stats', (req, res) => {
  const c = certStatsQuery(req.query);
  if (c.error) return res.status(400).json({ error: c.error });
  res.json(repo.certStats(c.range, c.models, c.filters));
});

// 단말 전체 국내/해외 · 인증종류 분류 통계. from·to를 주면 그 기간(인증완료일 기준)만.
app.get('/api/cert-summary', (req, res) => {
  const c = certStatsQuery({ from: req.query.from, to: req.query.to });
  if (c.error) return res.status(400).json({ error: c.error });
  res.json(repo.certSummary(c.range));
});

// Task 5. 인증종류 + Test type + Test 목적 + 모델명 4가지로 신규 의뢰의 진행차수를 산출.
// Task 0: 4가지 조건이 동시에 일치해야 한다는 지시서 문면대로 cert_type도 필수로 받는다.
app.get('/api/next-round', (req, res) => {
  const model = String(req.query.model_name || '').trim();
  if (!model) return res.status(400).json({ error: 'model_name은 필수입니다.' });
  const certType = String(req.query.cert_type || '').trim();
  if (!certType) return res.status(400).json({ error: 'cert_type은 필수입니다.' });
  res.json(repo.nextRound(model, req.query.test_purpose, certType, req.query.test_type));
});

// Task 6. QE 전체 리소스 현황. 미완 의뢰(예약대기·예약확정·진행중)의 소요 slot을
// 담당자별로 모아 영업일수로 환산한다. as_of는 테스트·소급조회용(기본값 오늘).
app.get('/api/resources', (req, res) => {
  // 기준일은 서버 로컬 날짜다. UTC로 계산하면 KST 00:00~09:00에 하루 뒤처진다.
  const asOf = String(req.query.as_of || '').trim() || holidays.today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) {
    return res.status(400).json({ error: 'as_of는 YYYY-MM-DD 형식이어야 합니다.' });
  }
  // days = 일별 현황을 볼 영업일 수 (기본 20일 = 4주). 과도한 계산을 막으려 5~60으로 제한한다.
  const days = Number(req.query.days);
  const horizon = Number.isFinite(days) ? Math.min(60, Math.max(5, Math.trunc(days))) : 20;
  res.json(resources.summarize(repo.openRequests(), asOf, horizon));
});

// Task 6-2. 반복 Fail·장기 미판정 병목 경고
app.get('/api/bottlenecks', (req, res) => {
  const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  res.json(repo.bottlenecks({
    roundThreshold: num(req.query.round, 5),
    staleDays: num(req.query.days, 14),
  }));
});

// 일일/주간 현황보고 (미리보기용 HTML + 집계)
const PERIODS = { daily: 'daily', weekly: 'weekly', certstats: 'certStats' };
const badPeriod = { error: 'period는 daily · weekly · certstats 중 하나여야 합니다.' };

app.get('/api/report/:period', (req, res) => {
  const fn = PERIODS[req.params.period];
  if (!fn) return res.status(400).json(badPeriod);
  const r = report[fn]();
  // 인증 통계는 reportData가 아니라 집계 결과라 기간을 range에서 꺼낸다.
  const from = r.data.from || (r.range && r.range.from);
  const to = r.data.to || (r.range && r.range.to);
  res.json({ period: req.params.period, from, to, counts: r.data.counts || null, html: r.html });
});

// 화면 내용을 메일 작성창에 그대로 붙여넣기 위한 본문 (인라인 스타일).
// 자동발송 본문(mailHtml)과 달리 모델명·담당자·코멘트가 들어간 화면용 html이라 사내 수신자 전용이다.
// certstats는 통계 탭에서 고른 기간·단말을 그대로 받는다. from·to가 없으면 전체 기간 누적.
app.get('/api/report/:period/copy', (req, res) => {
  const period = req.params.period;
  if (period === 'certstats') {
    const c = certStatsQuery(req.query);
    if (c.error) return res.status(400).json({ error: c.error });
    const r = report.certStatsCopy(c.range, new Date(), c.models, c.filters);
    return res.json({ period, subject: r.subject, html: r.html });
  }
  // 분류 통계(국내/해외 · 인증종류)는 기간만 받는다
  if (period === 'certsummary') {
    const c = certStatsQuery({ from: req.query.from, to: req.query.to });
    if (c.error) return res.status(400).json({ error: c.error });
    const r = report.certSummaryCopy(c.range, new Date());
    return res.json({ period, subject: r.subject, html: r.html });
  }
  const fn = PERIODS[period];
  if (!fn) return res.status(400).json(badPeriod);
  const r = report[fn]();
  res.json({ period, subject: r.subject, html: r.html });
});

// 현황보고 즉시 메일 발송 (수동 트리거). 엑셀(CSV) 첨부 동봉.
app.post('/api/report/:period/send', async (req, res) => {
  const fn = PERIODS[req.params.period];
  if (!fn) return res.status(400).json(badPeriod);
  const r = report[fn]();
  // 발송 본문은 집계 + 링크만 담긴 mailHtml (화면용 r.html과 다름)
  const sent = await notify.sendReportMail(r.subject, r.mailHtml);
  res.json({ sent });
});

// 의뢰자 제안 목록에서 숨긴 이름 조회/추가/복원 (의뢰 레코드는 보존)
app.get('/api/requesters/hidden', (req, res) => {
  res.json({ hidden: repo.hiddenRequesters() });
});

app.post('/api/requesters/hidden', (req, res) => {
  const name = req.body && req.body.name;
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: '숨길 의뢰자 이름이 필요합니다.' });
  }
  repo.hideRequester(name, actorOf(req));
  res.status(201).json({ hidden: repo.hiddenRequesters() });
});

app.delete('/api/requesters/hidden/:name', (req, res) => {
  const ok = repo.unhideRequester(decodeURIComponent(req.params.name));
  if (!ok) return res.status(404).json({ error: '숨김 목록에 없는 이름입니다.' });
  res.json({ hidden: repo.hiddenRequesters() });
});

app.get('/api/requests/:id', (req, res) => {
  const r = repo.get(Number(req.params.id));
  if (!r) return res.status(404).json({ error: '해당 의뢰를 찾을 수 없습니다.' });
  res.json(r);
});

app.get('/api/requests/:id/history', (req, res) => {
  res.json(repo.history(Number(req.params.id)));
});

app.post('/api/requests', (req, res) => {
  const { cert_type, model_name } = req.body;
  if (!CERT_TYPES.includes(cert_type)) {
    return res.status(400).json({ error: '인증종류는 Netflix NTS, Google xTS, Amazon AVTS 중 하나여야 합니다.' });
  }
  if (!model_name || !String(model_name).trim()) {
    return res.status(400).json({ error: '모델명은 필수입니다.' });
  }
  const created = repo.create(req.body, actorOf(req));
  res.status(201).json(created);
});

app.patch('/api/requests/:id', (req, res) => {
  if (req.body.status && !STATUSES.includes(req.body.status)) {
    return res.status(400).json({ error: '잘못된 상태값입니다.' });
  }
  if (req.body.cert_type && !CERT_TYPES.includes(req.body.cert_type)) {
    return res.status(400).json({ error: '잘못된 인증종류입니다.' });
  }
  const before = repo.get(Number(req.params.id));
  if (!before) return res.status(404).json({ error: '해당 의뢰를 찾을 수 없습니다.' });

  const after = repo.update(Number(req.params.id), req.body, actorOf(req));

  // 상태가 알림 대상으로 새로 바뀐 경우에만 메일 발송
  if (after.status !== before.status && NOTIFY_ON.includes(after.status)) {
    notify.sendStatusNotification(after, after.status);
  }
  res.json(after);
});

app.delete('/api/requests/:id', (req, res) => {
  const ok = repo.remove(Number(req.params.id), req.query.actor);
  if (!ok) return res.status(404).json({ error: '해당 의뢰를 찾을 수 없습니다.' });
  res.status(204).end();
});

// ---- Confluence QE Schedule 동기화 ----
app.get('/api/confluence/status', (req, res) => {
  res.json(confluence.status());
});

// 수동 동기화. 폴링 회차와 겹치면 busy 로 돌아온다.
app.post('/api/confluence/sync', async (req, res) => {
  try {
    const who = actorOf(req);
    res.json(await confluence.runOnce({ actor: who ? `Confluence 동기화 (${who})` : undefined }));
  } catch (err) {
    res.status(500).json({ ok: false, reason: err.message });
  }
});

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
app.listen(PORT, HOST, () => {
  console.log(`인증 일정 대시보드 실행 중: http://${HOST}:${PORT}`);
  backup.start();
  scheduler.start();
  confluence.start();
});
