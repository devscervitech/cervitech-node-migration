import { beforeEach, describe, expect, it, vi } from 'vitest';

// PUSH-01: every visible notification names the app's Android channel —
// posture-alerts for posture and goal alerts, reminders for scheduled nudges —
// so it does not land in Firebase's "Miscellaneous" fallback channel. One test
// per production send site; dev endpoints are classified explicitly.

const m = vi.hoisted(() => ({
  schedule: vi.fn(),
  userFind: vi.fn(),
  userFindById: vi.fn(),
  recordFind: vi.fn(),
  recordFindOne: vi.fn(),
  goalAggregate: vi.fn(),
  goalFindById: vi.fn(),
  sendBatch: vi.fn(),
  sendOne: vi.fn(),
}));

vi.mock('node-cron', () => ({ default: { schedule: (...a: unknown[]) => m.schedule(...a) } }));
vi.mock('../../src/models/AppUser', () => ({
  default: {
    find: (...a: unknown[]) => m.userFind(...a),
    findById: (...a: unknown[]) => m.userFindById(...a),
  },
}));
vi.mock('../../src/models/NeckAngleRecord', () => ({
  NeckAngleRecordModel: {
    find: (...a: unknown[]) => m.recordFind(...a),
    findOne: (...a: unknown[]) => m.recordFindOne(...a),
  },
}));
vi.mock('../../src/models/Goal', () => ({
  Goal: {
    aggregate: (...a: unknown[]) => m.goalAggregate(...a),
    findById: (...a: unknown[]) => m.goalFindById(...a),
  },
}));
vi.mock('../../src/models/GoalCycleCompletionReport', () => ({
  GoalCycleCompletionReport: vi.fn(function (this: any, fields: object) {
    Object.assign(this, fields);
    this.save = vi.fn(async () => undefined);
  }),
}));
vi.mock('../../src/models/ResponseRate', () => ({
  default: vi.fn(function (this: any) {
    this.save = vi.fn(async () => undefined);
  }),
}));
vi.mock('../../src/utils/utils', () => ({
  Utils: { compareAverageNeckAngle: vi.fn(async () => ['Posture title', 'Posture body']) },
}));
vi.mock('../../src/services/pushNotificationDriver', () => ({
  PushNotificationDriver: {
    sendBatch: (...a: unknown[]) => m.sendBatch(...a),
    sendPushNotification: (...a: unknown[]) => m.sendOne(...a),
  },
}));

import {
  startBadPostureAlertJob,
  startCheckInReminderJob,
  startGoalProgressJob,
  startGoalReminderJob,
} from '../../src/jobs/pushReminders.job';
import { buildGoalCyclePushPayload } from '../../src/services/goalCycle';
import { NeckAngleService } from '../../src/services/appUserServices/neckAngle.service';
import { AppUserService } from '../../src/services/appUserServices/appUserService.service';
import { FCMController } from '../../src/controllers/fcmToken.controller';
import { JobScheduler } from '../../src/services/JobScheduler';

const TOKEN = 'ExponentPushToken[abc]';

async function runCron(start: () => void) {
  m.schedule.mockClear();
  start();
  await (m.schedule.mock.calls[0][1] as () => Promise<void>)();
}

const sentBatch = () => m.sendBatch.mock.calls[0][0] as Array<{ channelId: string; data: { type: string } }>;

beforeEach(() => {
  vi.clearAllMocks();
  m.sendBatch.mockImplementation(async (batch: unknown[]) => ({ delivered: batch.map(() => true) }));
  m.sendOne.mockResolvedValue(true);
  const user = {
    _id: 'u1',
    fcmToken: TOKEN,
    isGoalOn: true,
    save: vi.fn(async () => undefined),
  };
  m.userFind.mockResolvedValue([user]);
  // Three slouchy readings in the last hour: enough for the posture jobs to act.
  m.recordFind.mockReturnValue({ select: vi.fn(async () => [{ angle: 20 }, { angle: 22 }, { angle: 24 }]) });
  m.recordFindOne.mockReturnValue({ sort: () => ({ select: async () => null }) });
  m.goalAggregate.mockReturnValue({
    exec: async () => [{ _id: 'g1', appUserId: 'u1', targetedAverageNeckAngle: 60 }],
  });
});

describe('visible notification channels (PUSH-01)', () => {
  it('goal-not-set reminder → reminders', async () => {
    m.userFind.mockResolvedValue([{ _id: 'u1', fcmToken: TOKEN, isGoalOn: false, save: vi.fn() }]);
    await runCron(startGoalReminderJob);
    expect(sentBatch()[0]).toMatchObject({ channelId: 'reminders', data: { type: 'goal_reminder' } });
  });

  it('check-in reminder → reminders', async () => {
    await runCron(startCheckInReminderJob);
    expect(sentBatch()[0]).toMatchObject({ channelId: 'reminders', data: { type: 'checkin_reminder' } });
  });

  it('goal-progress alert → posture-alerts', async () => {
    await runCron(startGoalProgressJob);
    expect(sentBatch()[0]).toMatchObject({ channelId: 'posture-alerts', data: { type: 'goal_progress' } });
  });

  it('bad-posture alert → posture-alerts', async () => {
    await runCron(startBadPostureAlertJob);
    expect(sentBatch()[0]).toMatchObject({ channelId: 'posture-alerts', data: { type: 'bad_posture_alert' } });
  });

  it.each(['DAILY', 'WEEKLY'] as const)('%s goal-cycle report → posture-alerts', (frequency) => {
    expect(buildGoalCyclePushPayload(0, frequency)).toMatchObject({
      channelId: 'posture-alerts',
      data: { type: 'goal_cycle_report', frequency },
    });
  });

  it('average-angle posture report → posture-alerts', async () => {
    await NeckAngleService.sendPushNotificationMessageForAverageNeckAngle({ userId: 'u1', averageNeckAngle: 25 });
    expect(m.sendOne).toHaveBeenCalledWith(
      expect.objectContaining({ to: TOKEN, channelId: 'posture-alerts', data: { type: 'average_angle_report' } })
    );
  });

  it('on-demand goal report → posture-alerts', async () => {
    m.recordFind.mockResolvedValue([{ angle: 50 }]);
    m.goalFindById.mockResolvedValue({ targetedAverageNeckAngle: 60 });
    m.userFindById.mockReturnValue({ exec: async () => ({ fcmToken: TOKEN }) });

    await AppUserService.calculateAverageOfLastWeekOrDay('u1', 'DAILY', new Date(), 'g1');

    expect(m.sendOne).toHaveBeenCalledWith(
      expect.objectContaining({ to: TOKEN, title: 'Your set goal', channelId: 'posture-alerts' })
    );
  });

  it('dev endpoints (/fcm/test-push, /fcm/test-scheduler) are classified as reminders', async () => {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
    await FCMController.testPush({ query: { token: TOKEN } } as any, res as any);
    expect(m.sendOne).toHaveBeenLastCalledWith(expect.objectContaining({ channelId: 'reminders' }));

    const addJob = vi.spyOn(JobScheduler, 'addJob').mockImplementation(() => undefined);
    await FCMController.testScheduler({ query: { token: TOKEN } } as any, res as any);
    await (addJob.mock.calls[0][2] as () => Promise<void>)();
    expect(m.sendOne).toHaveBeenLastCalledWith(expect.objectContaining({ channelId: 'reminders' }));
  });
});
