// CallKit 权威状态机全场景自动化测试：覆盖 1v1、群组多人、占线、并发竞态、振铃超时、
// 弱网重试幂等、客户端 Kill 心跳/宽限期恢复、声网 NCS 验签/乱序/兜底回收与推送设备管理。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import Database from 'better-sqlite3';
import {
  CallEngineError,
  createCallEngine,
  type CallRecordEvent,
  type CallSignalEvent,
} from '../callEngine.js';

/** 创建带内存 SQLite、可控虚拟时钟与 Mock 外部派发器的测试上下文 */
function createTestCtx(ncsSecret = 'test-ncs-secret') {
  const db = new Database(':memory:');
  let currentMs = 1_700_000_000_000;
  const signals: CallSignalEvent[] = [];
  const records: CallRecordEvent[] = [];
  let tokenSeq = 0;

  const engine = createCallEngine({
    db,
    now: () => currentMs,
    agoraAppId: 'test-agora-app',
    agoraAppCertificate: 'test-agora-cert',
    agoraTokenTtl: 3600,
    agoraNcsSecret: ncsSecret,
    ringTimeoutMs: 45_000,
    heartbeatTimeoutMs: 15_000,
    reconnectGraceMs: 30_000,
    groupMaxParticipants: 5,
    issueRtcToken: (channelName, rtcUid) => ({
      appId: 'test-agora-app',
      channelName,
      rtcUid,
      rtcToken: `mock-token-${++tokenSeq}-${rtcUid}`,
      expiresIn: 3600,
    }),
    dispatchSignal: async (event) => {
      signals.push(event);
    },
    dispatchRecord: async (event) => {
      records.push(event);
    },
  });

  return {
    engine,
    signals,
    records,
    advance(ms: number) {
      currentMs += ms;
    },
    close() {
      db.close();
    },
  };
}

test('1v1 全链路：发起 -> 振铃 -> 接听（含多端停铃与 Token）-> 挂断写话单', async () => {
  const ctx = createTestCtx();
  try {
    const inv = await ctx.engine.invite({
      initiatorId: 'alice',
      callType: 'single',
      mediaType: 'video',
      calleeId: 'bob',
      deviceId: 'ios-a1',
    });
    assert.equal(inv.call.status, 'INVITING');
    assert.equal(inv.call.stateVersion, 1);
    assert.ok(inv.rtc?.rtcToken);
    assert.equal(ctx.signals.at(-1)?.action, 'emkit.call.invite');
    assert.deepEqual(ctx.signals.at(-1)?.toUsers, ['bob']);

    const ringed = await ctx.engine.ring({
      callId: inv.call.callId,
      userId: 'bob',
      deviceId: 'ios-b1',
    });
    assert.equal(ringed.call.status, 'RINGING');
    assert.equal(ringed.call.stateVersion, 2);

    const acc = await ctx.engine.accept({
      callId: inv.call.callId,
      userId: 'bob',
      deviceId: 'ios-b1',
    });
    assert.equal(acc.call.status, 'CONNECTED');
    assert.equal(acc.call.stateVersion, 3);
    assert.ok(acc.rtc.rtcToken);
    // 验证向 bob 同账号其他设备发送了多端停铃事件
    const multiDeviceSignal = ctx.signals.find(
      (s) => s.action === 'emkit.call.handled_on_other_device' && s.toUsers.includes('bob'),
    );
    assert.ok(multiDeviceSignal);
    assert.equal(multiDeviceSignal.ext.handledByDeviceId, 'ios-b1');

    // 推进 65 秒后挂断
    ctx.advance(65_000);
    const ended = await ctx.engine.hangup({ callId: inv.call.callId, userId: 'alice' });
    assert.equal(ended.call.status, 'ENDED');
    assert.equal(ended.call.durationSec, 65);
    assert.equal(ctx.records.length, 1);
    assert.equal(ctx.records[0].record.summaryText, '视频通话 01:05');
  } finally {
    ctx.close();
  }
});

test('1v1 被叫占线拦截与弱网 requestId 幂等重试', async () => {
  const ctx = createTestCtx();
  try {
    // 幂等重试：同一 requestId 发起两次返回完全相同的 callId 与 Token
    const first = await ctx.engine.invite({
      initiatorId: 'alice',
      callType: 'single',
      mediaType: 'audio',
      calleeId: 'bob',
      requestId: 'req-invite-001',
    });
    const retry = await ctx.engine.invite({
      initiatorId: 'alice',
      callType: 'single',
      mediaType: 'audio',
      calleeId: 'bob',
      requestId: 'req-invite-001',
    });
    assert.equal(retry.call.callId, first.call.callId);
    assert.equal(retry.rtc?.rtcToken, first.rtc?.rtcToken);

    // 第三人 carol 呼叫正在振铃中的 bob -> 直接返回 busy: true 并落忙线话单
    const busyRes = await ctx.engine.invite({
      initiatorId: 'carol',
      callType: 'single',
      mediaType: 'audio',
      calleeId: 'bob',
    });
    assert.equal(busyRes.busy, true);
    assert.equal(busyRes.call.status, 'BUSY');
    assert.equal(busyRes.rtc, undefined);
    assert.equal(ctx.records.at(-1)?.record.summaryText, '对方忙线中');
  } finally {
    ctx.close();
  }
});

test('1v1 并发竞态裁决（取消 vs 接听）与 45s 振铃超时', async () => {
  const ctx = createTestCtx();
  try {
    // 场景 A：主叫先 cancel，被叫随后 accept 被 409 拦截
    const c1 = await ctx.engine.invite({
      initiatorId: 'alice',
      callType: 'single',
      mediaType: 'audio',
      calleeId: 'bob',
    });
    const cancelled = await ctx.engine.cancel({ callId: c1.call.callId, userId: 'alice' });
    assert.equal(cancelled.call.status, 'CANCELLED');
    assert.equal(ctx.signals.at(-1)?.ext.cancelPush, true);

    await assert.rejects(
      () => ctx.engine.accept({ callId: c1.call.callId, userId: 'bob' }),
      (err: unknown) => err instanceof CallEngineError && err.httpStatus === 409,
    );

    // 场景 B：45s 振铃无人接听 -> tick 自动转 TIMEOUT 并下发撤回推送
    const c2 = await ctx.engine.invite({
      initiatorId: 'alice',
      callType: 'single',
      mediaType: 'video',
      calleeId: 'bob',
    });
    ctx.advance(45_000);
    const tickRes = await ctx.engine.tick();
    assert.deepEqual(tickRes.timedOutCalls, [c2.call.callId]);
    assert.equal(ctx.engine.getCallSnapshot(c2.call.callId)?.status, 'TIMEOUT');
    assert.equal(ctx.records.at(-1)?.record.summaryText, '对方无应答');
  } finally {
    ctx.close();
  }
});

test('群组多人二维状态机：互斥、拒绝不解散、群横幅主动加入、中途拉人、最后一人离房回收', async () => {
  const ctx = createTestCtx();
  try {
    const grp = await ctx.engine.invite({
      initiatorId: 'u1',
      callType: 'group',
      mediaType: 'video',
      groupId: 'grp_100',
      invitees: ['u2', 'u3'],
    });
    assert.equal(grp.call.status, 'ACTIVE');

    // 单群互斥：同一群不可并发开第二个房间
    await assert.rejects(
      () =>
        ctx.engine.invite({
          initiatorId: 'u4',
          callType: 'group',
          mediaType: 'audio',
          groupId: 'grp_100',
          invitees: ['u5'],
        }),
      (err: unknown) =>
        err instanceof CallEngineError &&
        err.httpStatus === 409 &&
        err.code === 'GROUP_CALL_ALREADY_ACTIVE',
    );

    // u2 拒绝不影响房间继续 ACTIVE，u3 接听
    const rj = await ctx.engine.reject({ callId: grp.call.callId, userId: 'u2' });
    assert.equal(rj.call.status, 'ACTIVE');
    await ctx.engine.accept({ callId: grp.call.callId, userId: 'u3' });

    // 未被点名邀请的群成员 u4 通过 getActiveCalls 看到群横幅并主动 join
    const activeForU4 = ctx.engine.getActiveCalls('u4', ['grp_100']);
    assert.equal(activeForU4.groupActiveCalls.length, 1);
    const joinedU4 = await ctx.engine.joinGroupCall({ callId: grp.call.callId, userId: 'u4' });
    assert.ok(joinedU4.rtc.rtcToken);

    // 中途拉人 u5
    const more = await ctx.engine.inviteMore({
      callId: grp.call.callId,
      inviterId: 'u3',
      invitees: ['u5'],
    });
    assert.deepEqual(more.invited, ['u5']);

    // u5 超时 + u1/u3 依次离开，仅剩 u4 孤身一人且无待接听成员 -> 自动回收房间
    ctx.advance(45_000);
    await ctx.engine.heartbeat({ callId: grp.call.callId, userId: 'u1' });
    await ctx.engine.heartbeat({ callId: grp.call.callId, userId: 'u3' });
    await ctx.engine.heartbeat({ callId: grp.call.callId, userId: 'u4' });
    await ctx.engine.tick(); // u5 振铃超时

    const afterU1Left = await ctx.engine.hangup({ callId: grp.call.callId, userId: 'u1' });
    assert.equal(afterU1Left.call.status, 'ACTIVE');

    const afterU3Left = await ctx.engine.hangup({ callId: grp.call.callId, userId: 'u3' });
    assert.equal(afterU3Left.call.status, 'ENDED');
    assert.equal(ctx.records.at(-1)?.conversationType, 'group');
  } finally {
    ctx.close();
  }
});

test('客户端被 Kill 与弱网重连：15s 心跳超时 -> 宽限期内恢复 -> 宽限期满掉线裁决', async () => {
  const ctx = createTestCtx();
  try {
    const inv = await ctx.engine.invite({
      initiatorId: 'alice',
      callType: 'single',
      mediaType: 'audio',
      calleeId: 'bob',
    });
    await ctx.engine.accept({ callId: inv.call.callId, userId: 'bob' });

    // 16s 后：alice 正常心跳，bob 没发心跳 -> bob 进入 RECONNECTING
    ctx.advance(16_000);
    await ctx.engine.heartbeat({ callId: inv.call.callId, userId: 'alice' });
    const t1 = await ctx.engine.tick();
    assert.equal(t1.reconnectingUsers.length, 1);
    assert.equal(t1.reconnectingUsers[0].userId, 'bob');
    assert.equal(ctx.engine.getCallSnapshot(inv.call.callId)?.status, 'RECONNECTING');

    // bob 在宽限期内冷启动恢复：调 getActiveCalls 拿到新 Token，再发 heartbeat 恢复 CONNECTED
    const recoveredSnap = ctx.engine.getActiveCalls('bob');
    assert.equal(recoveredSnap.myActiveCall?.callId, inv.call.callId);
    assert.ok(recoveredSnap.myActiveRtc?.rtcToken);

    const hb = await ctx.engine.heartbeat({ callId: inv.call.callId, userId: 'bob' });
    assert.equal(hb.recovered, true);
    assert.equal(hb.call.status, 'CONNECTED');

    // 再次模拟 bob 被彻底 Kill：16s 进 RECONNECTING + 再过 31s 宽限期满 -> 裁决 DROPPED 并结束 1v1
    ctx.advance(16_000);
    await ctx.engine.heartbeat({ callId: inv.call.callId, userId: 'alice' });
    await ctx.engine.tick();

    ctx.advance(31_000);
    await ctx.engine.heartbeat({ callId: inv.call.callId, userId: 'alice' });
    const t2 = await ctx.engine.tick();
    assert.equal(t2.droppedUsers[0].userId, 'bob');
    const finalCall = ctx.engine.getCallSnapshot(inv.call.callId);
    assert.equal(finalCall?.status, 'ENDED');
    assert.equal(finalCall?.endReason, 'dropped');
  } finally {
    ctx.close();
  }
});

test('声网 NCS Webhook：HMAC-SHA256 验签、noticeId 去重、clientSeq 防乱序、104 加速重连与 102 兜底回收', async () => {
  const secret = 'super-secret-ncs';
  const ctx = createTestCtx(secret);
  try {
    const inv = await ctx.engine.invite({
      initiatorId: 'alice',
      callType: 'single',
      mediaType: 'video',
      calleeId: 'bob',
    });
    const acc = await ctx.engine.accept({ callId: inv.call.callId, userId: 'bob' });
    const bobUid = acc.rtc.rtcUid;
    const channelName = inv.call.channelName;

    const sign = (raw: string) =>
      crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('hex');

    // 1. 伪造签名必须被 403 拒绝
    const badBody = { noticeId: 'n-bad', eventType: 104, payload: { channelName, uid: bobUid } };
    await assert.rejects(
      () =>
        ctx.engine.handleAgoraNcsEvent({
          rawBody: JSON.stringify(badBody),
          signatureV2: 'deadbeef',
          body: badBody,
        }),
      (err: unknown) => err instanceof CallEngineError && err.httpStatus === 403,
    );

    // 2. 合法 104（clientSeq=200）加速将 bob 置为 RECONNECTING
    const leaveBody = {
      noticeId: 'n-leave-200',
      eventType: 104,
      payload: { channelName, uid: bobUid, clientSeq: 200 },
    };
    const leaveRaw = JSON.stringify(leaveBody);
    const r1 = await ctx.engine.handleAgoraNcsEvent({
      rawBody: leaveRaw,
      signatureV2: sign(leaveRaw),
      body: leaveBody,
    });
    assert.equal(r1.accepted, true);
    assert.equal(ctx.engine.getCallSnapshot(inv.call.callId)?.status, 'RECONNECTING');

    // 3. 同一 noticeId 重复投递 -> 幂等忽略
    const rDup = await ctx.engine.handleAgoraNcsEvent({
      rawBody: leaveRaw,
      signatureV2: sign(leaveRaw),
      body: leaveBody,
    });
    assert.equal(rDup.duplicate, true);

    // 4. 乱序到达的旧 103（clientSeq=150 < 200）必须被忽略，不能把 bob 错恢复成 JOINED
    const staleJoinBody = {
      noticeId: 'n-join-150',
      eventType: 103,
      payload: { channelName, uid: bobUid, clientSeq: 150 },
    };
    const staleRaw = JSON.stringify(staleJoinBody);
    const rStale = await ctx.engine.handleAgoraNcsEvent({
      rawBody: staleRaw,
      signatureV2: sign(staleRaw),
      body: staleJoinBody,
    });
    assert.equal(rStale.ignored, 'stale_client_seq');
    assert.equal(ctx.engine.getCallSnapshot(inv.call.callId)?.status, 'RECONNECTING');

    // 5. 102 channel_destroy 兜底回收房间
    const destroyBody = {
      noticeId: 'n-destroy-1',
      eventType: 102,
      payload: { channelName },
    };
    const destroyRaw = JSON.stringify(destroyBody);
    await ctx.engine.handleAgoraNcsEvent({
      rawBody: destroyRaw,
      signatureV2: sign(destroyRaw),
      body: destroyBody,
    });
    const finalCall = ctx.engine.getCallSnapshot(inv.call.callId);
    assert.equal(finalCall?.status, 'ENDED');
    assert.equal(finalCall?.endReason, 'channel_destroyed');
  } finally {
    ctx.close();
  }
});

test('Token 续期与设备离线推送 Token 注册/查询/解绑', async () => {
  const ctx = createTestCtx();
  try {
    const inv = await ctx.engine.invite({
      initiatorId: 'alice',
      callType: 'single',
      mediaType: 'audio',
      calleeId: 'bob',
    });
    const renewed = ctx.engine.renewToken({ callId: inv.call.callId, userId: 'alice' });
    assert.ok(renewed.rtc.rtcToken);

    // 未加入房间的 bob 不可续期
    assert.throws(
      () => ctx.engine.renewToken({ callId: inv.call.callId, userId: 'bob' }),
      (err: unknown) => err instanceof CallEngineError && err.httpStatus === 403,
    );

    // 推送设备注册、更新、查询、解绑
    ctx.engine.upsertPushDevice({
      userId: 'bob',
      deviceId: 'iphone-16',
      platform: 'ios',
      apnsVoipToken: 'voip-token-1',
    });
    ctx.engine.upsertPushDevice({
      userId: 'bob',
      deviceId: 'iphone-16',
      platform: 'ios',
      apnsVoipToken: 'voip-token-2',
    });
    const list = ctx.engine.listPushDevices('bob');
    assert.equal(list.length, 1);
    assert.equal(list[0].apnsVoipToken, 'voip-token-2');
    assert.equal(ctx.engine.deletePushDevice('bob', 'iphone-16'), true);
    assert.equal(ctx.engine.listPushDevices('bob').length, 0);
  } finally {
    ctx.close();
  }
});
