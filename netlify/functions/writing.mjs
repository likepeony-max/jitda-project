// 생각씨앗 글쓰기 공용 저장소 (Netlify Functions + Netlify Blobs)
// 학생 기기에서 쓴 글을 서버에 모아 두고, 선생님 대시보드가 같은 데이터를 읽어 갑니다.
//   GET  /api/writing?grade=4학년&className=2반   -> 그 학급의 진행 기록 + 포트폴리오
//   POST /api/writing {type:'record', key, record}      -> 학생 진행 기록 저장(record:null 이면 삭제)
//   POST /api/writing {type:'portfolio', item}          -> 완성한 글을 포트폴리오에 추가
//   POST /api/writing {type:'reset', grade, className}  -> 학급 기록 초기화
import { getStore } from '@netlify/blobs';

const GRADE_RE = /^([1-6])학년$/;
const CLASS_RE = /^([1-9]|1[0-2])반$/;
const MAX_BODY = 256 * 1024;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

function classPath(grade, className) {
  const g = GRADE_RE.exec(String(grade || ''));
  const c = CLASS_RE.exec(String(className || ''));
  if (!g || !c) return null;
  return `g${g[1]}/c${c[1]}`;
}

function parseKey(key) {
  const m = /^([1-6]학년)-((?:[1-9]|1[0-2])반)-([1-9]|[12][0-9]|30)$/.exec(String(key || ''));
  if (!m) return null;
  return { grade: m[1], className: m[2], seat: Number(m[3]), base: classPath(m[1], m[2]) };
}

async function readClass(store, grade, className) {
  const base = classPath(grade, className);
  const [recList, pfList] = await Promise.all([
    store.list({ prefix: `rec/${base}/` }),
    store.list({ prefix: `pf/${base}/` }),
  ]);
  const records = {};
  await Promise.all(
    recList.blobs.map(async ({ key }) => {
      const seat = key.split('/').pop();
      const value = await store.get(key, { type: 'json' });
      if (value) records[`${grade}-${className}-${seat}`] = value;
    }),
  );
  const portfolio = [];
  await Promise.all(
    pfList.blobs.map(async ({ key }) => {
      const items = await store.get(key, { type: 'json' });
      if (Array.isArray(items)) portfolio.push(...items);
    }),
  );
  portfolio.sort((a, b) => (a.updated || 0) - (b.updated || 0));
  return { records, portfolio };
}

export default async (req) => {
  const store = getStore({ name: 'thought-seed-writing', consistency: 'strong' });

  try {
    if (req.method === 'GET') {
      const url = new URL(req.url);
      const grade = url.searchParams.get('grade');
      const className = url.searchParams.get('className');
      if (!classPath(grade, className)) return json({ error: '학년/반 값이 올바르지 않아요.' }, 400);
      const data = await readClass(store, grade, className);
      return json({ ok: true, ...data, serverTime: Date.now() });
    }

    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

    const text = await req.text();
    if (text.length > MAX_BODY) return json({ error: '글이 너무 길어요.' }, 413);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: '잘못된 요청이에요.' }, 400);
    }

    if (body.type === 'record') {
      const info = parseKey(body.key);
      if (!info) return json({ error: '출석번호 정보가 올바르지 않아요.' }, 400);
      const blobKey = `rec/${info.base}/${info.seat}`;
      if (body.record === null) {
        await store.delete(blobKey);
        return json({ ok: true, deleted: true });
      }
      if (typeof body.record !== 'object') return json({ error: '기록 형식이 올바르지 않아요.' }, 400);
      const existing = await store.get(blobKey, { type: 'json' });
      // 더 최근 기록이 이미 있으면(다른 기기에서 이어 쓴 경우) 덮어쓰지 않아요.
      if (existing && (existing.updated || 0) > (body.record.updated || 0)) {
        return json({ ok: true, stale: true, record: existing });
      }
      await store.setJSON(blobKey, body.record);
      return json({ ok: true });
    }

    if (body.type === 'portfolio') {
      const item = body.item || {};
      const base = classPath(item.grade, item.className);
      const seat = Number(item.seat);
      if (!base || !(seat >= 1 && seat <= 30) || !item.id) return json({ error: '포트폴리오 정보가 올바르지 않아요.' }, 400);
      const blobKey = `pf/${base}/${seat}`;
      const items = (await store.get(blobKey, { type: 'json' })) || [];
      if (!items.some((entry) => entry.id === item.id)) {
        items.push(item);
        await store.setJSON(blobKey, items);
      }
      return json({ ok: true });
    }

    if (body.type === 'reset') {
      const base = classPath(body.grade, body.className);
      if (!base) return json({ error: '학년/반 값이 올바르지 않아요.' }, 400);
      const [recList, pfList] = await Promise.all([
        store.list({ prefix: `rec/${base}/` }),
        store.list({ prefix: `pf/${base}/` }),
      ]);
      await Promise.all([...recList.blobs, ...pfList.blobs].map(({ key }) => store.delete(key)));
      return json({ ok: true, removed: recList.blobs.length + pfList.blobs.length });
    }

    return json({ error: '알 수 없는 요청이에요.' }, 400);
  } catch (error) {
    console.error(error);
    return json({ error: '서버 저장소에 연결하지 못했어요.' }, 500);
  }
};

export const config = { path: '/api/writing' };
