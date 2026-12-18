import { ObjectId } from 'mongodb';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';
import { mockDeep } from 'vitest-mock-extended';

import {
  ExecutionStatus,
  MomoErrorType,
  type MomoEvent,
  type MomoJob,
  type MomoOptions,
  MongoSchedule,
} from '../../src/index.js';
import { toJobDefinition, tryToIntervalJob } from '../../src/job/Job.js';
import type { JobRepository } from '../../src/repository/JobRepository.js';
import type { SchedulesRepository } from '../../src/repository/SchedulesRepository.js';
import { initLoggingForTests } from '../utils/logging.js';
import { matchObject } from '../utils/matchers.js';

const schedulesRepositoryMock = mockDeep<SchedulesRepository>();
const jobRepositoryMock = mockDeep<JobRepository>();
vi.mock('../../src/Connection', () => {
  return {
    Connection: {
      create: async (_options: MomoOptions) => {
        return {
          getJobRepository: () => jobRepositoryMock,
          getSchedulesRepository: () => schedulesRepositoryMock,
          disconnect: async () => undefined,
        };
      },
    },
  };
});

describe('Schedule', () => {
  const scheduleName = 'schedule';
  const momoJob: MomoJob = {
    name: 'test job',
    schedule: { interval: 'one minute', firstRunAfter: 0 },
    handler: vi.fn(),
  };
  const entityWithId = {
    _id: new ObjectId(),
    ...toJobDefinition(tryToIntervalJob(momoJob)._unsafeUnwrap()),
  };

  let mongoSchedule: MongoSchedule;

  beforeEach(async () => {
    vi.clearAllMocks();

    jobRepositoryMock.find.mockResolvedValue([]);
    schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);

    mongoSchedule = await MongoSchedule.connect({
      scheduleName,
      url: 'mongodb://does.not/matter',
    });
    initLoggingForTests(mongoSchedule);
  });

  afterEach(async () => {
    await mongoSchedule.disconnect();
  });

  it('emits logs', async () => {
    const caughtEvents: string[] = [];
    const caughtErrors: string[] = [];
    mongoSchedule.on('debug', (event: MomoEvent) =>
      caughtEvents.push(event.message),
    );
    mongoSchedule.on('error', (event: MomoEvent) =>
      caughtErrors.push(event.message),
    );

    await mongoSchedule.start();

    expect(caughtEvents).toEqual([
      'starting the schedule',
      'This schedule is active',
      'This schedule just turned active',
      'Finished starting scheduled jobs',
    ]);
    expect(caughtErrors).toEqual([]);
  });

  it('successfully defines a job when concurrency > 0 and maxRunning is not set', async () => {
    const defined = await mongoSchedule.define({ ...momoJob, concurrency: 3 });

    expect(defined).toBe(true);
  });

  describe('run', () => {
    it('runs a job once', async () => {
      await mongoSchedule.define(momoJob);

      jobRepositoryMock.findOne
        .calledWith(matchObject({ name: momoJob.name }))
        .mockResolvedValue(entityWithId);
      schedulesRepositoryMock.addExecution
        .calledWith(momoJob.name, 0)
        .mockResolvedValue({
          added: true,
          running: 0,
        });

      const result = await mongoSchedule.run(momoJob.name);

      expect(result).toEqual({
        status: ExecutionStatus.finished,
        handlerResult: 'finished',
      });
      expect(momoJob.handler).toHaveBeenCalledTimes(1);
    });

    it('runs a job once after delay', async () => {
      await mongoSchedule.define(momoJob);

      jobRepositoryMock.findOne
        .calledWith(matchObject({ name: momoJob.name }))
        .mockResolvedValue(entityWithId);
      schedulesRepositoryMock.addExecution
        .calledWith(momoJob.name, 0)
        .mockResolvedValue({
          added: true,
          running: 0,
        });

      const result = await mongoSchedule.run(momoJob.name, undefined, 500);

      expect(result).toEqual({
        status: ExecutionStatus.finished,
        handlerResult: 'finished',
      });
      expect(momoJob.handler).toHaveBeenCalledTimes(1);
    });

    it('runs a "never" job once', async () => {
      await mongoSchedule.define({
        ...momoJob,
        schedule: { interval: 'never' },
      });

      jobRepositoryMock.findOne
        .calledWith(matchObject({ name: momoJob.name }))
        .mockResolvedValue(entityWithId);
      schedulesRepositoryMock.addExecution
        .calledWith(momoJob.name, 0)
        .mockResolvedValue({
          added: true,
          running: 0,
        });

      const result = await mongoSchedule.run(momoJob.name);

      expect(result).toEqual({
        status: ExecutionStatus.finished,
        handlerResult: 'finished',
      });
      expect(momoJob.handler).toHaveBeenCalledTimes(1);
    });

    it('does not run job once when job is not found', async () => {
      const result = await mongoSchedule.run('not defined');

      expect(result).toEqual({ status: ExecutionStatus.notFound });
    });

    it('skips running job once when job is not found in repository', async () => {
      await mongoSchedule.define(momoJob);

      jobRepositoryMock.findOne
        .calledWith(matchObject({ name: momoJob.name }))
        .mockResolvedValue(undefined);

      const result = await mongoSchedule.run(momoJob.name);

      expect(result).toEqual({ status: ExecutionStatus.notFound });
    });

    it('skips running job once when maxRunning is reached', async () => {
      await mongoSchedule.define(momoJob);

      jobRepositoryMock.findOne
        .calledWith(matchObject({ name: momoJob.name }))
        .mockResolvedValue(entityWithId);
      schedulesRepositoryMock.addExecution
        .calledWith(momoJob.name, 0)
        .mockResolvedValue({
          added: false,
          running: 0,
        });

      const result = await mongoSchedule.run(momoJob.name);

      expect(result).toEqual({ status: ExecutionStatus.maxRunningReached });
      expect(momoJob.handler).toHaveBeenCalledTimes(0);
    });
  });

  it('counts jobs', async () => {
    await mongoSchedule.define(momoJob);

    expect(mongoSchedule.count()).toBe(1);
  });

  describe('without error listener', () => {
    let consoleError: MockInstance<typeof console.error>;

    beforeEach(() => {
      mongoSchedule.removeAllListeners('error');
      consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      consoleError.mockRestore();
    });

    it('reports a failing job on the console instead of throwing', async () => {
      const error = new Error('job failed');
      await mongoSchedule.define({
        ...momoJob,
        handler: () => {
          throw error;
        },
      });
      jobRepositoryMock.findOne
        .calledWith(matchObject({ name: momoJob.name }))
        .mockResolvedValue(entityWithId);
      schedulesRepositoryMock.addExecution
        .calledWith(momoJob.name, 0)
        .mockResolvedValue({ added: true, running: 0 });

      const result = await mongoSchedule.run(momoJob.name);

      expect(result).toEqual({
        status: ExecutionStatus.failed,
        handlerResult: error.message,
      });
      expect(consoleError).toHaveBeenCalledWith(
        `[momo] ${MomoErrorType.executeJob}: job failed`,
        { name: momoJob.name },
        error,
      );
    });

    it('returns false for an invalid job and reports it on the console', async () => {
      const defined = await mongoSchedule.define({
        ...momoJob,
        schedule: { interval: 'not an interval' },
      });

      expect(defined).toBe(false);
      expect(consoleError).toHaveBeenCalledWith(
        `[momo] ${MomoErrorType.defineJob}: job cannot be defined`,
        expect.anything(),
        expect.any(Error),
      );
    });

    it('starts without throwing when the database is unavailable and reports it on the console', async () => {
      const error = new Error('database unavailable');
      schedulesRepositoryMock.setActiveSchedule.mockRejectedValueOnce(error);

      await expect(mongoSchedule.start()).resolves.toBeUndefined();

      expect(consoleError.mock.calls).toContainEqual(
        expect.arrayContaining([
          `[momo] ${MomoErrorType.internal}: Pinging or cleaning the Schedules repository failed`,
          error,
        ]),
      );
    });
  });
});
