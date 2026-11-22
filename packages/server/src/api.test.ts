/**
 * M4 控制面契约（app.inject，不起端口）。
 *
 * 三条"改坏了会静默出事"的地方必须有用例：
 * ① 控制面三个标志互不覆盖（复选框 / 这一场 / 立即检查）；
 * ② 会话视图的派生字段（段数、时长、有无产物）与库一致；
 * ③ WS 升级必须认证 —— 没有它，局域网里任何人 `wscat` 就能看你的录制流水。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';

process.env['LOG_LEVEL'] = 'silent';

import { createHostAdapter } from '@tidewatch/host-adapter';
import { buildApp } from './app.ts';
import { loadOrCreateToken, SESSION_COOKIE } from './auth.ts';
import { TidewatchService } from './service.ts';

const dirs: string[] = [];
const apps: FastifyInstance[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Ctx {
  app: FastifyInstance;
  service: TidewatchService;
  dataRoot: string;
  sid: string;
  get<T = Record<string, unknown>>(url: string): Promise<{ statusCode: number; body: T }>;
  send<T = Record<string, unknown>>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown): Promise<{ statusCode: number; body: T }>;
}

async function makeApp(): Promise<Ctx> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'tidewatch-api-'));
  dirs.push(dataRoot);
  const resourceRoot = process.cwd();
  const host = createHostAdapter({
    dataRoot,
    resourceRoot,
    defaultDownloads: join(dataRoot, 'downloads'),
    port: 8686,
  });
  const service = new TidewatchService({
    dataRoot,
    resourceRoot,
    host,
    version: 'test',
    port: 8686,
    engine: false,
    logger: { info: () => undefined, warn: () => undefined },
  });
  const app = await buildApp({ dataRoot, service, engine: false, version: 'test' });
  apps.push(app);

  const { token } = loadOrCreateToken(dataRoot);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { token } });
  const sid = /tw_session=([^;]+)/.exec(String(login.headers['set-cookie']))?.[1] ?? '';
  const cookie = `${SESSION_COOKIE}=${sid}`;

  return {
    app,
    service,
    dataRoot,
    sid,
    get: async <T>(url: string) => {
      const res = await app.inject({ method: 'GET', url, headers: { cookie } });
      return { statusCode: res.statusCode, body: res.json<T>() };
    },
    send: async <T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => {
      const res = await app.inject({
        method,
        url,
        headers: { cookie, 'x-tidewatch-client': '1' },
        ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
      });
      return { statusCode: res.statusCode, body: res.json<T>() };
    },
  };
}

describe('任务控制面', () => {
  it('重复地址：409 带回已有任务 id（界面据此定位，而不是只报"已存在"）', async () => {
    const c = await makeApp();
    const url = 'https://live.bilibili.com/6192987';
    const task = c.service.store.addTask({ url, platform: 'bilibili', monitorEnabled: true });

    const res = await c.send<{ error: string; message: string; taskId: string }>('POST', '/api/tasks', { url });
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('duplicate');
    expect(res.body.taskId).toBe(task.id);
    // 去重发生在探测之前：不该因为重复而多发一次插件调用（也没有真的联网）
    expect(c.service.store.listTasks()).toHaveLength(1);
  });

  it('三个标志互不覆盖：复选框=自动 / 按钮=这一场 / 徽标=状态', async () => {
    const c = await makeApp();
    const task = c.service.store.addTask({ url: 'https://live.douyin.com/1', platform: 'douyin', monitorEnabled: true });

    const list = await c.get<{ tasks: { id: string; runtime: { state: string }; latestSession: unknown }[] }>('/api/tasks');
    expect(list.statusCode).toBe(200);
    expect(list.body.tasks[0]?.runtime.state).toBe('idle');
    expect(list.body.tasks[0]?.latestSession).toBeNull();

    // 关掉自动档不影响"这一场"
    const off = await c.send<{ task: { monitorEnabled: boolean } }>('POST', `/api/tasks/${task.id}/monitor`, {
      enabled: false,
    });
    expect(off.body.task.monitorEnabled).toBe(false);

    const rec = await c.send<{ task: { recordRequested: boolean; checkNow: boolean } }>(
      'POST',
      `/api/tasks/${task.id}/record`,
      { recording: true },
    );
    expect(rec.body.task.recordRequested).toBe(true);
    expect(rec.body.task.checkNow).toBe(true);
    // 自动档仍然是关的：两个标志是正交的
    expect(c.service.store.getTask(task.id)?.monitorEnabled).toBe(false);

    // 手动停止 → 不再挂"这一场"
    const stop = await c.send<{ task: { recordRequested: boolean } }>('POST', `/api/tasks/${task.id}/record`, {
      recording: false,
    });
    expect(stop.statusCode).toBe(200);
    expect(c.service.store.getTask(task.id)?.recordRequested).toBe(false);

    const check = await c.send('POST', `/api/tasks/${task.id}/check`);
    expect(check.statusCode).toBe(200);
    expect(c.service.store.getTask(task.id)?.checkNow).toBe(true);
  });

  it('非法参数一律 400，且不落库', async () => {
    const c = await makeApp();
    const task = c.service.store.addTask({ url: 'https://live.douyin.com/2', platform: 'douyin', monitorEnabled: true });

    expect((await c.send('PATCH', `/api/tasks/${task.id}`, { segmentTimeS: 5 })).statusCode).toBe(400);
    expect((await c.send('PATCH', `/api/tasks/${task.id}`, { postprocess: 'weird' })).statusCode).toBe(400);
    expect((await c.send('PATCH', `/api/tasks/${task.id}`, { maxSessionS: 60 })).statusCode).toBe(400);
    expect((await c.send('PATCH', `/api/tasks/${task.id}`, { maxSessionBytes: 10 })).statusCode).toBe(400);

    const ok = await c.send<{ task: { segmentTimeS: number } }>('PATCH', `/api/tasks/${task.id}`, {
      segmentTimeS: 600,
      postprocess: 'per_segment',
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body.task.segmentTimeS).toBe(600);
    expect(c.service.store.getTask(task.id)?.postprocess).toBe('per_segment');
  });

  it('监控时段：合法段落库、脏段 400、空数组恢复全天', async () => {
    const c = await makeApp();
    const task = c.service.store.addTask({ url: 'https://live.douyin.com/4', platform: 'douyin', monitorEnabled: true });

    // 新任务默认全天（空数组），老库升级后行为不变
    expect(c.service.store.getTask(task.id)?.monitorWindows).toEqual([]);

    const ok = await c.send<{ task: { monitorWindows: { start: string; end: string }[] } }>(
      'PATCH',
      `/api/tasks/${task.id}`,
      { monitorWindows: [{ start: '19:00', end: '02:00' }, { start: '12:00', end: '13:30' }] },
    );
    expect(ok.statusCode).toBe(200);
    expect(ok.body.task.monitorWindows).toHaveLength(2);
    expect(ok.body.task.monitorWindows[0]).toEqual({ start: '19:00', end: '02:00' });

    // 起止相同 = 没填完 → 400（而不是静默存成"永不监控"）
    expect(
      (await c.send('PATCH', `/api/tasks/${task.id}`, { monitorWindows: [{ start: '08:00', end: '08:00' }] })).statusCode,
    ).toBe(400);
    expect(
      (await c.send('PATCH', `/api/tasks/${task.id}`, { monitorWindows: [{ start: '25:00', end: '26:00' }] })).statusCode,
    ).toBe(400);
    expect((await c.send('PATCH', `/api/tasks/${task.id}`, { monitorWindows: 'nope' })).statusCode).toBe(400);

    // 空数组 = 恢复全天
    const reset = await c.send<{ task: { monitorWindows: unknown[] } }>('PATCH', `/api/tasks/${task.id}`, {
      monitorWindows: [],
    });
    expect(reset.statusCode).toBe(200);
    expect(reset.body.task.monitorWindows).toEqual([]);
  });

  it('删除任务会级联删除会话索引（磁盘文件保留）—— 已知行为，UI 必须提前告知', async () => {
    const c = await makeApp();
    const task = c.service.store.addTask({ url: 'https://live.douyin.com/3', platform: 'douyin' });
    const sessionId = c.service.store.createSession({
      taskId: task.id,
      startedAt: new Date().toISOString(),
      outputDir: '/out/x',
      origin: 'new',
    });

    expect((await c.send('DELETE', `/api/tasks/${task.id}`)).statusCode).toBe(200);
    expect(c.service.store.getTask(task.id)).toBeUndefined();
    // schema 里 sessions.task_id 是 ON DELETE CASCADE：任务一删，历史索引跟着走
    expect(c.service.store.getSession(sessionId)).toBeUndefined();
    expect((await c.get(`/api/sessions/${sessionId}`)).statusCode).toBe(404);
  });
});

describe('会话与事件', () => {
  it('会话视图带段数/时长/有无产物，详情带分段与产物', async () => {
    const c = await makeApp();
    const task = c.service.store.addTask({ url: 'https://live.douyin.com/4', platform: 'douyin', streamerName: '主播A' });
    const startedAt = new Date().toISOString();
    const sessionId = c.service.store.createSession({
      taskId: task.id,
      startedAt,
      outputDir: '/out/主播A/1',
      origin: 'new',
    });
    c.service.store.endSession(sessionId, 'offline', startedAt);
    for (const partNo of [1, 2]) {
      c.service.store.insertSegment({
        sessionId,
        path: `/out/主播A/1/s_part00${String(partNo)}.ts`,
        partNo,
        startedAt,
        durationS: 60,
        sizeBytes: 1024,
        integrity: 'ok',
      });
    }
    c.service.store.upsertArtifact({
      sessionId,
      path: '/out/主播A/1/主播A.mp4',
      kind: 'merged',
      durationS: 120,
      sizeBytes: 2048,
      createdAt: startedAt,
    });
    c.service.store.insertEvent({ kind: 'recording.gap', payload: { after_part: 1 }, sessionId });

    const list = await c.get<{ sessions: { segmentCount: number; durationS: number; hasArtifact: boolean }[] }>(
      '/api/sessions',
    );
    expect(list.body.sessions[0]).toMatchObject({ segmentCount: 2, durationS: 120, hasArtifact: true });

    const detail = await c.get<{ segments: unknown[]; artifacts: unknown[] }>(`/api/sessions/${sessionId}`);
    expect(detail.body.segments).toHaveLength(2);
    expect(detail.body.artifacts).toHaveLength(1);

    const events = await c.get<{ events: { kind: string }[] }>(`/api/sessions/${sessionId}/events`);
    expect(events.body.events.map((e) => e.kind)).toContain('recording.gap');

    expect((await c.get('/api/sessions/nope')).statusCode).toBe(404);
  });

  it('后处理用 202 + 事件反馈，不是同步 HTTP', async () => {
    const c = await makeApp();
    const task = c.service.store.addTask({ url: 'https://live.douyin.com/5', platform: 'douyin' });
    const sessionId = c.service.store.createSession({
      taskId: task.id,
      startedAt: new Date().toISOString(),
      outputDir: '/out/empty',
      origin: 'new',
    });
    const res = await c.send<{ ok: boolean }>('POST', `/api/sessions/${sessionId}/merge`, {});
    expect(res.statusCode).toBe(202);
    expect(res.body.ok).toBe(true);
  });

  it('事件支持 since 游标补齐（WS 断线的兜底路径）', async () => {
    const c = await makeApp();
    c.service.store.insertEvent({ kind: 'a', payload: {} });
    const first = c.service.store.insertEvent({ kind: 'b', payload: {} });
    c.service.store.insertEvent({ kind: 'c', payload: {} });

    const res = await c.get<{ events: { id: number; kind: string }[] }>(`/api/events?since=${String(first)}`);
    expect(res.body.events.map((e) => e.kind)).toEqual(['c']);
  });
});

describe('跨会话合并', () => {
  /** 造一场已结束的会话 */
  function session(c: Ctx, hour: number, ended = true): string {
    const task =
      c.service.store.listTasks()[0] ??
      c.service.store.addTask({ url: 'https://live.bilibili.com/1', platform: 'bilibili', streamerName: '主播A' });
    const id = c.service.store.createSession({
      taskId: task.id,
      startedAt: new Date(2026, 10, 1, hour, 0, 0).toISOString(),
      outputDir: `/out/s${String(hour)}`,
      origin: 'new',
    });
    if (ended) c.service.store.endSession(id, 'offline', new Date(2026, 10, 1, hour, 30, 0).toISOString());
    return id;
  }

  it('参数与状态校验：少于两场 400、不存在 404、还在录 409', async () => {
    const c = await makeApp();
    const a = session(c, 20);
    const b = session(c, 21);
    const open = session(c, 22, false);

    expect((await c.send('POST', '/api/merges', { sessionIds: [a] })).statusCode).toBe(400);
    expect((await c.send('POST', '/api/merges', { sessionIds: 'abc' })).statusCode).toBe(400);
    expect((await c.send('POST', '/api/merges', { sessionIds: [a, 'nope'] })).statusCode).toBe(404);
    const rejected = await c.send<{ error: string }>('POST', '/api/merges', { sessionIds: [a, open] });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.body.error).toBe('session-open');

    // 被拒的请求不留垃圾任务行
    expect(c.service.store.listMergeJobs()).toHaveLength(0);

    const ok = await c.send<{ job: { id: string; sessionIds: string[]; status: string } }>('POST', '/api/merges', {
      // 逆序提交：受理后必须按开始时间排
      sessionIds: [b, a],
    });
    expect(ok.statusCode).toBe(202);
    expect(ok.body.job.sessionIds).toEqual([a, b]);
    expect(ok.body.job.status).toBe('queued');
  });

  it('受理后异步执行，明细带源会话；没有分段 → skipped 而不是永远"合并中"', async () => {
    const c = await makeApp();
    const a = session(c, 20);
    const b = session(c, 21);
    const created = await c.send<{ job: { id: string } }>('POST', '/api/merges', { sessionIds: [a, b] });
    const id = created.body.job.id;

    // 轮询到终态：源分段不存在 → 立刻 skipped
    let status = 'queued';
    for (let i = 0; i < 100 && (status === 'queued' || status === 'running'); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      status = c.service.store.getMergeJob(id)?.status ?? 'missing';
    }
    expect(status).toBe('skipped');

    const detail = await c.get<{ merge: { status: string }; sources: { id: string; missing: boolean }[] }>(
      `/api/merges/${id}`,
    );
    expect(detail.statusCode).toBe(200);
    expect(detail.body.merge.status).toBe('skipped');
    expect(detail.body.sources.map((s) => s.id)).toEqual([a, b]);
    expect(detail.body.sources.every((s) => !s.missing)).toBe(true);

    expect((await c.get('/api/merges/does-not-exist')).statusCode).toBe(404);
    const list = await c.get<{ merges: { id: string }[] }>('/api/merges');
    expect(list.body.merges[0]?.id).toBe(id);
  });
});

describe('设置', () => {
  it('GET 带路径与运行时信息（缺件不下载，只给引导）', async () => {
    const c = await makeApp();
    const res = await c.get<{ settings: Record<string, unknown>; paths: Record<string, string>; runtime: Record<string, unknown> }>(
      '/api/settings',
    );
    expect(res.statusCode).toBe(200);
    expect(res.body.settings['pollIntervalS']).toBe(30);
    expect(res.body.paths['dataRoot']).toBe(c.dataRoot);
    expect(res.body.runtime['ffmpeg']).toBeTruthy();
    expect(res.body.runtime['cookieBackend']).toBeTruthy();
  });

  it('范围校验 + 立刻生效的提示语区分「重启生效」与「已生效」', async () => {
    const c = await makeApp();
    expect((await c.send('PUT', '/api/settings', { pollIntervalS: 2 })).statusCode).toBe(400);
    expect((await c.send('PUT', '/api/settings', { notify: 'x' })).statusCode).toBe(400);
    expect((await c.send('PUT', '/api/settings', { faststart: 'maybe' })).statusCode).toBe(400);

    const poll = await c.send<{ settings: { pollIntervalS: number }; note: string }>('PUT', '/api/settings', {
      pollIntervalS: 60,
    });
    expect(poll.body.settings.pollIntervalS).toBe(60);
    expect(poll.body.note).toContain('重启');

    const fast = await c.send<{ settings: { faststart: string }; note: string }>('PUT', '/api/settings', {
      faststart: 'on',
    });
    expect(fast.body.settings.faststart).toBe('on');
    expect(fast.body.note).toBe('已生效');

    const out = await c.send<{ note: string }>('PUT', '/api/settings', { outputDir: '/tmp/elsewhere' });
    expect(out.body.note).toContain('录制目录');
  });
});

describe('通知', () => {
  it('列表带未读数，已读后归零', async () => {
    const c = await makeApp();
    const id1 = c.service.store.insertNotification({ kind: 'merge_failed', level: 'error', title: '合并失败', body: 'x' });
    c.service.store.insertNotification({ kind: 'recording_ended', level: 'info', title: '录制结束', body: 'y' });

    const list = await c.get<{ unread: number; notifications: unknown[] }>('/api/notifications');
    expect(list.body.unread).toBe(2);
    expect(list.body.notifications).toHaveLength(2);

    const read = await c.send<{ unread: number }>('POST', '/api/notifications/read', { ids: [id1] });
    expect(read.body.unread).toBe(1);
  });

  it('标已读后向所有在线客户端广播未读数（否则别的标签页角标不动）', async () => {
    const c = await makeApp();
    c.service.store.insertNotification({ kind: 'merge_failed', level: 'error', title: '合并失败', body: 'x' });
    // 「标记已读」是阅读动作，不进 events 表，所以不能靠事件增量推送；
    // 少了这条广播，手机点了已读、桌面端角标会一直停在旧数字。
    await c.app.listen({ port: 0, host: '127.0.0.1' });
    const address = c.app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const frame = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/api/ws`, {
        headers: { cookie: `${SESSION_COOKIE}=${c.sid}` },
      });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('3s 内没收到 notifications_read'));
      }, 3_000);
      ws.on('message', (data: Buffer) => {
        const text = data.toString('utf8');
        // hello 先到，标已读的通知消息在它之后
        if (!text.includes('notifications_read')) return;
        clearTimeout(timer);
        ws.close();
        resolve(text);
      });
      ws.on('open', () => {
        void c.send('POST', '/api/notifications/read', { ids: [] });
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(JSON.parse(frame)).toMatchObject({ type: 'notifications_read', unread: 0 });
  });
});

describe('诊断与回放', () => {
  it('诊断包落 exports/ 并返回绝对路径（无壳形态没有保存对话框）', async () => {
    const c = await makeApp();
    const res = await c.send<{ path: string }>('POST', '/api/diagnostics/export');
    expect(res.statusCode).toBe(200);
    expect(res.body.path.startsWith(join(c.dataRoot, 'exports'))).toBe(true);
    expect(existsSync(res.body.path)).toBe(true);

    const md = await c.app.inject({
      method: 'GET',
      url: '/api/diagnostics',
      headers: { cookie: `${SESSION_COOKIE}=${c.sid}` },
    });
    expect(md.statusCode).toBe(200);
    expect(md.body).toContain('TideWatch');
  });

  it('/api/videos 只放行录制目录内（防目录穿越）', async () => {
    const c = await makeApp();
    expect((await c.get('/api/videos')).statusCode).toBe(400);
    const escape = await c.get('/api/videos?path=/etc/passwd');
    expect(escape.statusCode).toBe(403);
  });
});

describe('WS 事件流鉴权', () => {
  it('没有 session cookie 的升级被拒绝（不能靠 query token 绕过）', async () => {
    const c = await makeApp();
    await c.app.listen({ port: 0, host: '127.0.0.1' });
    const address = c.app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    expect(port).toBeGreaterThan(0);

    const result = await new Promise<{ opened: boolean; status?: number }>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/api/ws`);
      const timer = setTimeout(() => {
        ws.terminate();
        resolve({ opened: false });
      }, 3_000);
      ws.on('open', () => {
        clearTimeout(timer);
        ws.close();
        resolve({ opened: true });
      });
      ws.on('unexpected-response', (_req, res) => {
        clearTimeout(timer);
        resolve({ opened: false, ...(res.statusCode === undefined ? {} : { status: res.statusCode }) });
      });
      ws.on('error', () => {
        clearTimeout(timer);
        resolve({ opened: false });
      });
    });

    expect(result.opened).toBe(false);
    expect(result.status).toBe(401);
  });

  it('带 cookie 的升级成功，并先收到 hello 游标', async () => {
    const c = await makeApp();
    await c.app.listen({ port: 0, host: '127.0.0.1' });
    const address = c.app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const hello = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/api/ws`, {
        headers: { cookie: `${SESSION_COOKIE}=${c.sid}` },
      });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('3s 内没收到 hello'));
      }, 3_000);
      ws.on('message', (data: Buffer) => {
        clearTimeout(timer);
        const text = data.toString('utf8');
        ws.close();
        resolve(text);
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    expect(JSON.parse(hello)).toMatchObject({ type: 'hello' });
  });
});

describe('SSE 事件流（主通道）', () => {
  it('没有会话 cookie 时直接 401，不会挂住连接', async () => {
    const c = await makeApp();
    await c.app.listen({ port: 0, host: '127.0.0.1' });
    const address = c.app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const res = await fetch(`http://127.0.0.1:${String(port)}/api/events/stream`, {
      signal: AbortSignal.timeout(3_000),
    });
    expect(res.status).toBe(401);
    await res.text();
  });

  it('先发 hello，再推新事件，且 event 帧带 id（Last-Event-ID 全靠它）', async () => {
    const c = await makeApp();
    await c.app.listen({ port: 0, host: '127.0.0.1' });
    const address = c.app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const res = await fetch(`http://127.0.0.1:${String(port)}/api/events/stream`, {
      headers: { cookie: `${SESSION_COOKIE}=${c.sid}` },
      signal: AbortSignal.timeout(8_000),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    // 反代必须关缓冲，头要给出去
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    if (reader === undefined) return;
    const decoder = new TextDecoder();
    let buf = '';
    const until = async (needle: string): Promise<void> => {
      while (!buf.includes(needle)) {
        const chunk = await reader.read();
        if (chunk.done === true) throw new Error(`流提前结束，已收到：${buf}`);
        buf += decoder.decode(chunk.value, { stream: true });
      }
    };

    await until('event: hello');
    // 泵每 500ms 一拍，插一条事件后要等它推过来
    c.service.store.insertEvent({ kind: 'test.tick' });
    await until('event: event');
    expect(buf).toMatch(/id: \d+\nevent: event/);
    await reader.cancel();
  });
});

describe('事件归档与保留', () => {
  it('会话时间线不再被"最新 1000 条"窗口挤空', async () => {
    const c = await makeApp();
    const task = c.service.store.addTask({ url: 'https://live.douyin.com/9', platform: 'douyin', streamerName: '老会话' });
    const sessionId = c.service.store.createSession({
      taskId: task.id,
      startedAt: new Date().toISOString(),
      outputDir: '/out/老会话/1',
      origin: 'new',
    });
    c.service.store.insertEvent({ kind: 'recording.gap', payload: { after_part: 1 }, sessionId });
    // 之后又发生了 1500 条无关事件（一次升级前，这会让它彻底看不见）
    for (let i = 0; i < 1500; i += 1) c.service.store.insertEvent({ kind: 'task.state_changed', taskId: task.id });

    const res = await c.get<{ events: { kind: string }[] }>(`/api/sessions/${sessionId}/events`);
    expect(res.statusCode).toBe(200);
    expect(res.body.events.map((e) => e.kind)).toEqual(['recording.gap']);
  });

  it('立即归档：过期过程事件进 gzip 后删除，结果事件留着', async () => {
    const c = await makeApp();
    // 启动时恢复扫描自己会写一条 recovery.done，所以断言用增量而不是绝对值
    const base = c.service.store.eventsInfo();
    const old = new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString();
    const processId = c.service.store.insertEvent({ kind: 'task.state_changed', payload: { state: 'waiting' } });
    const resultId = c.service.store.insertEvent({ kind: 'session.ended', payload: { reason: 'offline' } });
    c.service.store.db.prepare('UPDATE events SET ts = ? WHERE id IN (?, ?)').run(old, processId, resultId);

    const before = await c.get<{
      policy: { processDays: number; resultDays: number };
      events: { total: number; process: number; result: number };
      archive: { files: number };
      dbBytes: number;
    }>('/api/retention');
    expect(before.body.policy).toEqual({ processDays: 7, resultDays: 90 });
    expect(before.body.events).toMatchObject({
      total: base.total + 2,
      process: base.process + 1,
      result: base.result + 1,
    });
    expect(before.body.dbBytes).toBeGreaterThan(0);

    const run = await c.send<{ deleted: { process: number; result: number }; files: string[]; summary: string }>(
      'POST',
      '/api/retention/run',
    );
    expect(run.statusCode).toBe(200);
    // 40 天前的过程事件删掉；结果事件还没到 90 天，不动
    expect(run.body.deleted).toEqual({ process: 1, result: 0 });
    expect(run.body.files).toHaveLength(1);
    expect(run.body.summary).toContain('1 条');

    const after = await c.get<{ events: { total: number; process: number; result: number }; archive: { files: number; bytes: number } }>(
      '/api/retention',
    );
    expect(after.body.events).toMatchObject({
      total: base.total + 1,
      process: base.process,
      result: base.result + 1,
    });
    expect(after.body.archive.files).toBe(1);
    expect(after.body.archive.bytes).toBeGreaterThan(0);
  });
});

/**
 * 画质建议（`GET /api/tasks/:id/quality-advice`）。
 *
 * 算法本身在 `core/qualityAdvice.test.ts` 里测透了；这里只钉住契约：
 * 404、空数据不编推荐值、任务上设的画质要原样带出来。
 */
describe('画质建议', () => {
  interface SeedPart {
    partNo: number;
    durationS: number;
    height: number;
    profile: string;
  }

  function seed(
    c: Ctx,
    opts: { parts: SeedPart[]; startedAt: string; quality?: string | null },
  ): string {
    const task = c.service.store.addTask({
      url: `https://live.bilibili.com/${String(Date.now())}${String(Math.random())}`,
      platform: 'bilibili',
      streamerName: '画质测试',
      ...(opts.quality === undefined ? {} : { quality: opts.quality }),
    });
    const sessionId = c.service.store.createSession({
      taskId: task.id,
      startedAt: opts.startedAt,
      outputDir: join(c.dataRoot, 'downloads', '画质测试'),
      origin: 'new',
    });
    for (const p of opts.parts) {
      const size = p.height === 1080 ? '1920x1080' : '1280x720';
      c.service.store.insertSegment({
        sessionId,
        path: join(c.dataRoot, 'downloads', '画质测试', `part${String(p.partNo)}.ts`),
        partNo: p.partNo,
        startedAt: opts.startedAt,
        durationS: p.durationS,
        sizeBytes: 1024,
        integrity: 'ok',
        video: {
          codec: 'h264',
          profile: p.profile,
          width: p.height === 1080 ? 1920 : 1280,
          height: p.height,
          pixFmt: 'yuv420p',
          layoutHash: `h264-${size}-yuv420p+aac-48000-2`,
        },
        audio: { codec: 'aac', sampleRate: 48000, channels: 2 },
      });
    }
    c.service.store.endSession(sessionId, 'offline', opts.startedAt);
    return task.id;
  }

  it('任务不存在返回 404', async () => {
    const c = await makeApp();
    expect((await c.get('/api/tasks/not-exist/quality-advice')).statusCode).toBe(404);
  });

  it('没有分段时不编推荐值，明确说"先录一场"', async () => {
    const c = await makeApp();
    const task = c.service.store.addTask({
      url: 'https://live.bilibili.com/1001',
      platform: 'bilibili',
      streamerName: '空数据主播',
    });
    const res = await c.get<{ taskId: string; advice: { recommendation: unknown; notes: string[] } }>(
      `/api/tasks/${task.id}/quality-advice`,
    );
    expect(res.statusCode).toBe(200);
    expect(res.body.taskId).toBe(task.id);
    expect(res.body.advice.recommendation).toBeNull();
    expect(res.body.advice.notes[0]).toContain('先录一场');
  });

  it('按历史时长给出稳定档位，并把任务上设的画质带出来', async () => {
    const c = await makeApp();
    const id = seed(c, {
      startedAt: '2026-11-20T20:00:00.000Z',
      quality: '超清',
      parts: [
        { partNo: 1, durationS: 600, height: 1080, profile: 'High' },
        { partNo: 2, durationS: 3600, height: 720, profile: 'Main' },
        { partNo: 3, durationS: 3600, height: 720, profile: 'Main' },
      ],
    });

    const res = await c.get<{
      streamerName: string;
      advice: {
        sessions: number;
        totalDurationS: number;
        recommendation: { height: number | null; label: string; share: number; stable: boolean } | null;
        aligned: boolean;
        groups: { label: string; onlyAtStart: boolean }[];
      };
    }>(`/api/tasks/${id}/quality-advice`);

    expect(res.statusCode).toBe(200);
    expect(res.body.streamerName).toBe('画质测试');
    expect(res.body.advice.recommendation).toMatchObject({
      height: 720,
      label: '1280×720 Main',
      stable: true,
    });
    expect(res.body.advice.recommendation?.share).toBeCloseTo(7200 / 7800, 5);
    expect(res.body.advice.aligned).toBe(true);
    const hd = res.body.advice.groups.find((g) => g.label === '1920×1080 High');
    expect(hd?.onlyAtStart).toBe(true);
  });

  it('空字符串画质等价于"未固定"，任务里存的是 null', async () => {
    const c = await makeApp();
    const id = seed(c, {
      startedAt: '2026-11-20T20:00:00.000Z',
      parts: [{ partNo: 1, durationS: 600, height: 720, profile: 'Main' }],
      quality: '',
    });
    const res = await c.get<{ advice: { aligned: boolean; notes: string[] } }>(
      `/api/tasks/${id}/quality-advice`,
    );
    expect(res.body.advice.notes.some((n) => n.includes('房间此刻能给的最高档'))).toBe(true);
  });
});

/**
 * 优雅关闭：`stop` 之后进程必须能自己退。
 *
 * SSE 是 `reply.hijack()` 拿到的裸响应，永远不会自己结束；如果关闭时不断开它，
 * `app.close()` 会一直等 —— 表现就是 stop 之后端口被占着、进程赖着不走。
 */
describe('优雅关闭', () => {
  it('SSE 还挂着时 close() 也要在 2 秒内完成，并主动断开这条流', async () => {
    const c = await makeApp();
    await c.app.listen({ port: 0, host: '127.0.0.1' });
    const address = c.app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${String(port)}/api/events/stream`, {
      headers: { cookie: `${SESSION_COOKIE}=${c.sid}` },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    // 读到首帧，确认流真的建立起来了
    await reader?.read();

    const t0 = Date.now();
    await c.app.close();
    const cost = Date.now() - t0;

    expect(cost).toBeLessThan(2_000);
    // 服务端主动 end，客户端这一侧能读到流结束
    const tail = await reader?.read().catch(() => ({ done: true as const, value: undefined }));
    expect(tail?.done).toBe(true);
    ac.abort();
  }, 10_000);
});
