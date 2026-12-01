import Fastify, { type FastifyInstance } from 'fastify';
import fastifyWebsocket from '@fastify/websocket';
import { getCctv, getEventsAfter, latestEmittedId, type Db } from '@traffic-room/db';
import type { ItsClient } from '@traffic-room/its';
import { RESUME_LIMIT, errorCode, parseClientMessage, type ClientMessage, type ServerMessage, type Timing } from '@traffic-room/shared';
import { createHub, toIncidentMessage, type Hub } from './hub.ts';
import { createDailyQuota, refreshCctv, type CctvUrlResult, type DailyQuota } from './cctv-refresh.ts';
import type { MetricsState } from './metrics.ts';
import { registerSse } from './sse.ts';

export interface ServerDeps {
  db: Db;
  its: ItsClient;
  now: () => Date;
  timing: Timing;
  allowedOrigins: string[];
  /** 스케줄러가 broadcast 할 허브. 없으면 내부에서 만든다. */
  hub?: Hub;
  quota?: DailyQuota;
  /** false 면 refresh 요청에도 ITS 를 부르지 않고 저장된 주소만 돌려준다. 기본은 true. */
  cctvRefresh?: boolean;
  /**
   * 이 시간 동안 아무 메시지도 없으면 끊는다. 클라이언트 ping 은 25초 주기지만 백그라운드 탭에서는
   * 브라우저가 타이머를 1분 단위로 늦출 수 있어 넉넉히 둔다.
   */
  idleMs?: number;
  logger?: boolean;
  /** 있으면 `GET /sse/metrics` 로 이 지표 상태를 흘린다. */
  metrics?: MetricsState;
  /** 연결·메시지 한도. 빠진 값은 WS_LIMITS 기본값을 쓴다. */
  limits?: Partial<WsLimits>;
  /** 메시지 속도 계산용 시계(밀리초). 테스트에서 바꿔 끼운다. */
  clock?: () => number;
}

/**
 * /ws 는 Origin 만 확인하고 열린다. 브라우저가 아닌 클라이언트는 Origin 을 마음대로 보낼 수 있어서,
 * 작은 메시지 하나가 DB 조회와 큰 응답으로 불어나지 않도록 연결 단위로 한도를 건다.
 * 정상 화면은 25초마다 ping 하나, CCTV 를 누를 때 cctv.request 하나 정도만 보낸다.
 */
export interface WsLimits {
  /** 서버 전체 동시 연결 수. 넘으면 새 연결을 1013 으로 닫는다. */
  maxConnections: number;
  /** 클라이언트 메시지 한 개의 최대 크기. 넘으면 ws 가 1009 로 닫는다. */
  maxPayloadBytes: number;
  /** 연결마다 한 번에 몰아 보낼 수 있는 메시지 수. */
  burst: number;
  /** 그 뒤로 초당 다시 채워지는 메시지 수. 다 쓰면 1008 로 닫는다. */
  refillPerSec: number;
  /** 연결마다 처리 대기 중인 작업 수 상한. 넘으면 1013 으로 닫는다. */
  maxPendingJobs: number;
  /** 상대가 읽지 않아 쌓인 송신 버퍼 상한. 넘으면 1013 으로 닫는다(재접속 때 lastId 로 따라잡는다). */
  maxBufferedBytes: number;
}

export const WS_LIMITS: WsLimits = {
  maxConnections: 500,
  maxPayloadBytes: 4 * 1024,
  burst: 20,
  refillPerSec: 1,
  maxPendingJobs: 100,
  maxBufferedBytes: 1024 * 1024,
};

const DAILY_REFRESH_LIMIT = 10;
const IDLE_CLOSE_CODE = 4000;
const POLICY_VIOLATION = 1008;
const TRY_AGAIN_LATER = 1013;

/** `?lastId=<n>` 을 읽는다. 0 이상의 정수가 아니면 없는 것으로 본다. */
function parseLastId(query: unknown): number | null {
  const raw = (query as { lastId?: unknown } | null)?.lastId;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const { db, its, now } = deps;
  const hub = deps.hub ?? createHub();
  const cctvRefresh = deps.cctvRefresh ?? true;
  const quota = deps.quota ?? createDailyQuota(DAILY_REFRESH_LIMIT);
  const idleMs = deps.idleMs ?? 120_000;
  const allowed = new Set(deps.allowedOrigins);
  const limits: WsLimits = { ...WS_LIMITS, ...deps.limits };
  const clock = deps.clock ?? Date.now;
  let connections = 0;

  const app = Fastify({ logger: deps.logger ? { level: 'info' } : false });
  await app.register(fastifyWebsocket, { options: { maxPayload: limits.maxPayloadBytes } });

  app.get('/health', async () => ({ ok: true }));
  if (deps.metrics) registerSse(app, deps.metrics, deps.allowedOrigins);

  app.get('/ws', { websocket: true }, (socket, req) => {
    const origin = req.headers.origin;
    if (!origin || !allowed.has(origin)) {
      socket.close(POLICY_VIOLATION, 'origin not allowed');
      return;
    }
    if (connections >= limits.maxConnections) {
      socket.close(TRY_AGAIN_LATER, 'server busy');
      return;
    }
    connections += 1;

    const send = (m: ServerMessage) => {
      if (socket.readyState !== socket.OPEN) return;
      if (socket.bufferedAmount > limits.maxBufferedBytes) {
        socket.close(TRY_AGAIN_LATER, 'slow consumer');
        return;
      }
      socket.send(JSON.stringify(m));
    };

    let idle: ReturnType<typeof setTimeout> | undefined;
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(() => socket.close(IDLE_CLOSE_CODE, 'idle'), idleMs);
    };
    touch();

    // hello · resume 응답 · 브로드캐스트를 모두 한 줄로 보낸다. hello 가 늘 첫 메시지이고,
    // resume 이 DB 를 기다리는 동안 온 브로드캐스트는 그 응답 뒤에 나간다(겹치면 중복일 뿐 빈틈은 없다).
    // 주소에 lastId 가 있으면 첫 작업 안에서 hello 바로 뒤에 resume 한다. 클라이언트가 onopen 에서
    // resume 을 보내던 때는 그 왕복 사이의 브로드캐스트가 lastId 를 앞질러 resume 응답이 버려졌다.
    let chain: Promise<void> = Promise.resolve();
    let pending = 0;
    const enqueue = (job: () => Promise<void>) => {
      if (socket.readyState !== socket.OPEN) return;
      if (pending >= limits.maxPendingJobs) {
        socket.close(TRY_AGAIN_LATER, 'too many pending');
        return;
      }
      pending += 1;
      chain = chain
        .then(job)
        .catch((e) => req.log.warn(`ws 처리 실패 code=${errorCode(e)}`))
        .finally(() => {
          pending -= 1;
        });
    };

    // 토큰 버킷: burst 만큼 몰아 보낼 수 있고, 초당 refillPerSec 개씩 다시 찬다.
    let tokens = limits.burst;
    let lastRefill = clock();
    const takeToken = (): boolean => {
      const t = clock();
      tokens = Math.min(limits.burst, tokens + ((t - lastRefill) / 1000) * limits.refillPerSec);
      lastRefill = t;
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    };

    socket.on('message', (data) => {
      if (socket.readyState !== socket.OPEN) return;
      if (!takeToken()) {
        socket.close(POLICY_VIOLATION, 'rate limit');
        return;
      }
      touch();
      const msg = parseClientMessage(String(data));
      if (!msg) return; // 잘못된 메시지는 무시하고 연결은 유지한다
      enqueue(() => handle(msg, send));
    });
    const resumeFrom = parseLastId(req.query);
    enqueue(async () => {
      send({
        id: 0, type: 'hello', ts: now().toISOString(),
        payload: { delayMinutes: deps.timing.delayMinutes, latestId: await latestEmittedId(db, now()) },
      });
      if (resumeFrom !== null) await resume(resumeFrom, send);
    });
    // 허브에는 바로 등록하되 push 는 위 작업 뒤에 줄을 선다. 등록을 resume 조회 뒤로 미루면
    // 조회와 등록 사이에 나간 이벤트를 영영 놓친다.
    const leave = hub.add({ push: (m) => enqueue(async () => send(m)) });
    socket.on('close', () => {
      connections -= 1;
      clearTimeout(idle);
      leave();
    });
  });

  async function cctvUrl(cctvId: string, refresh: boolean): Promise<CctvUrlResult> {
    if (refresh && cctvRefresh) return refreshCctv({ db, its, now, quota, timing: deps.timing }, cctvId);
    const c = await getCctv(db, cctvId);
    return c ? { url: c.url, reason: 'cached' } : { url: null, reason: 'unavailable' };
  }

  async function resume(lastId: number, send: (m: ServerMessage) => void): Promise<void> {
    const missed = await getEventsAfter(db, lastId, now(), RESUME_LIMIT);
    for (const e of missed) send(toIncidentMessage(e));
  }

  async function handle(msg: ClientMessage, send: (m: ServerMessage) => void): Promise<void> {
    switch (msg.type) {
      case 'ping':
        send({ id: 0, type: 'pong', ts: now().toISOString(), payload: {} });
        return;
      case 'resume':
        // 예전 클라이언트 호환용. 지금 클라이언트는 접속 주소의 lastId 로 resume 한다.
        await resume(msg.lastId, send);
        return;
      case 'cctv.request': {
        const r = await cctvUrl(msg.cctvId, msg.refresh);
        send({ id: 0, type: 'cctv.url', ts: now().toISOString(), payload: { cctvId: msg.cctvId, ...r } });
        return;
      }
    }
  }

  return app;
}
