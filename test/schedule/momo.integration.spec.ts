// biome-ignore-all lint/style/noNonNullAssertion: using null assertion in tests is fine

import { DateTime } from 'luxon';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { v4 as uuid } from 'uuid';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { Connection } from '../../src/Connection.js';
import {
  ExecutionStatus,
  type MomoErrorEvent,
  MomoErrorType,
  type MomoJob,
  MongoSchedule,
  momoError,
} from '../../src/index.js';
import { toJobDefinition, tryToIntervalJob } from '../../src/job/Job.js';
import type {
  CronSchedule,
  IntervalSchedule,
  TypedMomoJob,
} from '../../src/job/MomoJob.js';
import type { JobEntity } from '../../src/repository/JobEntity.js';
import type { JobRepository } from '../../src/repository/JobRepository.js';
import type { SchedulesRepository } from '../../src/repository/SchedulesRepository.js';
import { initLoggingForTests } from '../utils/logging.js';
import { sleep } from '../utils/sleep.js';
import { waitFor } from '../utils/waitFor.js';

interface TestJobHandler {
  handler: () => Promise<string>;
  duration: number;
  count: number;
  result: string;
  message: string;
  failJob: boolean;
}

describe('Momo', () => {
  const scheduleName = 'schedule';
  let receivedError: MomoErrorEvent | undefined;

  let mongo: MongoMemoryServer;
  let jobRepository: JobRepository;
  let schedulesRepository: SchedulesRepository;
  let mongoSchedule: MongoSchedule;
  let connection: Connection;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
  });

  afterAll(async () => {
    await mongo.stop();
  });

  afterEach(async () => {
    receivedError = undefined;
    expect(mongoSchedule.getUnexpectedErrorCount()).toBe(0);
    await schedulesRepository.delete();
    await jobRepository.delete();
    await mongoSchedule.disconnect();
    await connection.disconnect();
    vi.setConfig({ testTimeout: 5000 });
  });

  function createTestJobHandler(duration = 10): TestJobHandler {
    const jobHandler: TestJobHandler = {
      duration,
      count: 0,
      failJob: false,
      result: 'job result',
      message: 'something bad happened',
      handler: async () => {
        await sleep(duration);
        jobHandler.count++;
        if (jobHandler.failJob) {
          throw new Error(jobHandler.message);
        }
        return jobHandler.result;
      },
    };
    return jobHandler;
  }

  function createTestIntervalJob(
    jobHandler: TestJobHandler,
    schedule: IntervalSchedule,
  ): TypedMomoJob<IntervalSchedule> {
    return {
      name: `interval_test_job_${uuid()}`,
      handler: jobHandler.handler,
      schedule,
    };
  }

  function createTestCronJob(
    jobHandler: TestJobHandler,
    schedule: CronSchedule,
  ): TypedMomoJob<CronSchedule> {
    return {
      name: `cron_test_job_${uuid()}`,
      handler: jobHandler.handler,
      schedule,
    };
  }

  describe('with long ping interval', () => {
    beforeEach(async () => {
      mongoSchedule = await MongoSchedule.connect({
        scheduleName,
        url: mongo.getUri(),
      });

      // since we have no access to momo's connection to mongo, create our own to access mongo during the tests
      connection = await Connection.create(
        { url: mongo.getUri() },
        0,
        mongoSchedule.id(),
        scheduleName,
      );
      jobRepository = connection.getJobRepository();
      schedulesRepository = connection.getSchedulesRepository();

      initLoggingForTests(mongoSchedule);

      mongoSchedule.on('error', (error) => {
        receivedError = error;
      });
    });

    describe('single interval job', () => {
      let jobHandler: TestJobHandler;
      let intervalJob: TypedMomoJob<IntervalSchedule>;

      const interval = 300;

      beforeEach(() => {
        jobHandler = createTestJobHandler();
        intervalJob = createTestIntervalJob(jobHandler, {
          interval,
          firstRunAfter: 0,
        });
      });

      it('executes a job periodically', async () => {
        await mongoSchedule.define(intervalJob);

        await mongoSchedule.start();

        await waitFor(() => expect(jobHandler.count).toBe(1), 100);
        await waitFor(() => expect(jobHandler.count).toBe(2), interval);
      });

      it('executes job periodically after firstRunAfter', async () => {
        const firstRunAfter = 300;

        await mongoSchedule.define({
          ...intervalJob,
          schedule: { ...intervalJob.schedule, firstRunAfter },
        });

        await mongoSchedule.start();

        expect(jobHandler.count).toBe(0);
        await waitFor(
          () => expect(jobHandler.count).toBe(1),
          firstRunAfter + 100,
        );
        await waitFor(() => expect(jobHandler.count).toBe(2), interval);
      });

      it('executes job periodically with human-readable firstRunAfter', async () => {
        await mongoSchedule.define({
          ...intervalJob,
          schedule: { ...intervalJob.schedule, firstRunAfter: '1 second' },
        });

        await mongoSchedule.start();

        expect(jobHandler.count).toBe(0);
        await waitFor(() => expect(jobHandler.count).toBe(1), 1100);
        await waitFor(() => expect(jobHandler.count).toBe(2), interval);
      });

      it('executes job that was executed before', async () => {
        const jobEntity = {
          ...toJobDefinition(tryToIntervalJob(intervalJob)._unsafeUnwrap()),
          executionInfo: {
            lastStarted: DateTime.now().toISO(),
            lastFinished: DateTime.now().toISO(),
            lastResult: {
              status: ExecutionStatus.finished,
              handlerResult: 'I was executed',
            },
          },
        };
        await jobRepository.save(jobEntity);

        await sleep(100);
        await mongoSchedule.define(intervalJob);
        await mongoSchedule.start();

        await sleep(100);
        const jobs = await jobRepository.find({ name: intervalJob.name });
        expect(jobs[0]?.executionInfo).toEqual(jobEntity.executionInfo);

        await waitFor(() => expect(jobHandler.count).toBe(1), 200);
      });

      it('updates and executes job that was saved without schedule', async () => {
        const { interval, firstRunAfter } = intervalJob.schedule;
        const jobEntity = {
          name: intervalJob.name,
          concurrency: 1,
          interval,
          firstRunAfter,
          maxRunning: 0,
        };
        await jobRepository.save(jobEntity as unknown as JobEntity);

        await mongoSchedule.define(intervalJob);
        await mongoSchedule.start();

        expect(jobHandler.count).toBe(0);
        await waitFor(() => expect(jobHandler.count).toBe(1), +interval + 100);
      });

      it('updates and executes job that was saved without parsed values before', async () => {
        const { interval, firstRunAfter } = intervalJob.schedule;
        const jobEntity = {
          name: intervalJob.name,
          concurrency: 1,
          schedule: { interval, firstRunAfter },
          maxRunning: 0,
        };
        await jobRepository.save(jobEntity as JobEntity);

        await mongoSchedule.define(intervalJob);
        await mongoSchedule.start();

        expect(jobHandler.count).toBe(0);
        await waitFor(() => expect(jobHandler.count).toBe(1), +interval + 100);
      });

      it('saves executionInfo in mongo', async () => {
        await mongoSchedule.define(intervalJob);

        const jobs1 = await jobRepository.find({ name: intervalJob.name });
        expect(jobs1[0]!.executionInfo).toBeUndefined();

        await mongoSchedule.start();
        await waitFor(() => expect(jobHandler.count).toBe(1));

        const jobs2 = await jobRepository.find({ name: intervalJob.name });

        const executionInfo = jobs2[0]?.executionInfo;
        expect(executionInfo).toBeDefined();

        expect(
          DateTime.fromISO(executionInfo!.lastFinished).toMillis(),
        ).toBeGreaterThan(
          DateTime.fromISO(executionInfo!.lastStarted).toMillis(),
        );
        expect(executionInfo!.lastResult).toEqual({
          status: ExecutionStatus.finished,
          handlerResult: jobHandler.result,
        });
      });

      it('updates and reports failing job in mongo', async () => {
        jobHandler.failJob = true;
        await mongoSchedule.define(intervalJob);

        await mongoSchedule.start();
        await waitFor(() => expect(jobHandler.count).toBe(1));

        const executionInfo = await waitFor(async () => {
          const jobs = await jobRepository.find({ name: intervalJob.name });
          const executionInfo = jobs[0]?.executionInfo;
          expect(executionInfo?.lastFinished).toBeDefined();
          return executionInfo!;
        }, 200);

        expect(executionInfo.lastResult).toEqual({
          status: ExecutionStatus.failed,
          handlerResult: jobHandler.message,
        });
        expect(receivedError).toEqual({
          message: 'job failed',
          type: MomoErrorType.executeJob,
          data: { name: intervalJob.name },
          error: new Error(jobHandler.message),
        });
      });

      it('updates result message when job succeeds', async () => {
        jobHandler.failJob = true;
        await mongoSchedule.define(intervalJob);
        await mongoSchedule.start();

        await waitFor(() => expect(jobHandler.count).toBe(1));
        await waitFor(async () => {
          const jobs = await jobRepository.find({ name: intervalJob.name });
          expect(jobs[0]?.executionInfo?.lastResult).toEqual({
            status: ExecutionStatus.failed,
            handlerResult: jobHandler.message,
          });
        }, 200);

        jobHandler.failJob = false;
        await waitFor(() => expect(jobHandler.count).toBe(2));
        await waitFor(async () => {
          const jobs = await jobRepository.find({ name: intervalJob.name });
          expect(jobs[0]?.executionInfo?.lastResult).toEqual({
            status: ExecutionStatus.finished,
            handlerResult: jobHandler.result,
          });
        }, 200);
      });

      it('does not execute a job that was removed from mongo', async () => {
        await mongoSchedule.define(intervalJob);
        await mongoSchedule.start();

        await waitFor(() => expect(jobHandler.count).toBe(1));
        await jobRepository.delete();
        await sleep(interval + 100);

        expect(jobHandler.count).toBe(1);
      });

      it('updates maxRunning and concurrency from mongo', async () => {
        await mongoSchedule.define(intervalJob);

        const updatedConcurrency = 5;
        const updatedMaxRunning = 10;
        await jobRepository.updateOne(
          { name: intervalJob.name },
          {
            $set: {
              concurrency: updatedConcurrency,
              maxRunning: updatedMaxRunning,
            },
          },
        );

        await waitFor(async () => {
          const updatedJobs = await mongoSchedule.list();
          expect(updatedJobs[0]?.concurrency).toEqual(updatedConcurrency);
          expect(updatedJobs[0]?.maxRunning).toEqual(updatedMaxRunning);
        });

        await mongoSchedule.start();

        await waitFor(() => expect(jobHandler.count).toBe(updatedConcurrency));
      });

      it('does not update interval of started job from mongo', async () => {
        await mongoSchedule.define(intervalJob);

        await mongoSchedule.start();

        const updatedSchedule = {
          interval: '2 seconds',
          parsedInterval: 2000,
          firstRunAfter: 0,
          parsedFirstRunAfter: 0,
        };
        await jobRepository.updateOne(
          { name: intervalJob.name },
          { $set: { schedule: updatedSchedule } },
        );

        await waitFor(() => expect(jobHandler.count).toBe(1));

        const updatedJobs = await mongoSchedule.list();

        const { schedule, schedulerStatus } = updatedJobs[0]!;
        expect(schedule).toEqual({
          interval: updatedSchedule.interval,
          firstRunAfter: updatedSchedule.firstRunAfter,
        });

        const intervalSchedule = intervalJob.schedule;
        expect(schedulerStatus?.schedule).toEqual({
          interval: intervalSchedule.interval,
          firstRunAfter: intervalSchedule.firstRunAfter,
        });
        expect(schedulerStatus?.running).toBeGreaterThanOrEqual(0);
      });
    });

    describe('single cron job', () => {
      let jobHandler: TestJobHandler;
      let cronJob: MomoJob;

      beforeEach(() => {
        jobHandler = createTestJobHandler();
        cronJob = createTestCronJob(jobHandler, {
          cronSchedule: '*/1 * * * * *',
        });
      });

      it('executes a job periodically', async () => {
        await mongoSchedule.define(cronJob);

        await mongoSchedule.start();

        await waitFor(() => expect(jobHandler.count).toBe(1), 1200);
        await waitFor(() => expect(jobHandler.count).toBe(2), 1000);
      });

      it('saves executionInfo in mongo', async () => {
        await mongoSchedule.define(cronJob);

        const jobs1 = await jobRepository.find({ name: cronJob.name });
        expect(jobs1[0]!.executionInfo).toBeUndefined();

        await mongoSchedule.start();
        await waitFor(() => expect(jobHandler.count).toBe(1));

        const jobs2 = await jobRepository.find({ name: cronJob.name });

        const executionInfo = jobs2[0]?.executionInfo;
        expect(executionInfo).toBeDefined();

        expect(
          DateTime.fromISO(executionInfo!.lastFinished).toMillis(),
        ).toBeGreaterThan(
          DateTime.fromISO(executionInfo!.lastStarted).toMillis(),
        );
        expect(executionInfo!.lastResult).toEqual({
          status: ExecutionStatus.finished,
          handlerResult: jobHandler.result,
        });
      });

      it('updates and reports failing job in mongo', async () => {
        jobHandler.failJob = true;
        await mongoSchedule.define(cronJob);

        await mongoSchedule.start();
        await waitFor(() => expect(jobHandler.count).toBe(1));

        const executionInfo = await waitFor(async () => {
          const jobs = await jobRepository.find({ name: cronJob.name });
          const executionInfo = jobs[0]?.executionInfo;
          expect(executionInfo?.lastFinished).toBeDefined();
          return executionInfo!;
        }, 200);

        expect(executionInfo.lastResult).toEqual({
          status: ExecutionStatus.failed,
          handlerResult: jobHandler.message,
        });
        expect(receivedError).toEqual({
          message: 'job failed',
          type: MomoErrorType.executeJob,
          data: { name: cronJob.name },
          error: new Error(jobHandler.message),
        });
      });

      it('updates result message when job succeeds', async () => {
        jobHandler.failJob = true;
        await mongoSchedule.define(cronJob);
        await mongoSchedule.start();

        await waitFor(() => expect(jobHandler.count).toBe(1));
        await waitFor(async () => {
          const jobs = await jobRepository.find({ name: cronJob.name });
          expect(jobs[0]?.executionInfo?.lastResult).toEqual({
            status: ExecutionStatus.failed,
            handlerResult: jobHandler.message,
          });
        }, 200);

        jobHandler.failJob = false;
        await waitFor(() => expect(jobHandler.count).toBe(2));
        await waitFor(async () => {
          const jobs = await jobRepository.find({ name: cronJob.name });
          expect(jobs[0]?.executionInfo?.lastResult).toEqual({
            status: ExecutionStatus.finished,
            handlerResult: jobHandler.result,
          });
        }, 200);
      });

      it('can be stopped', async () => {
        await mongoSchedule.define(cronJob);
        await mongoSchedule.start();

        await waitFor(() => expect(jobHandler.count).toBe(1), 1200);

        await mongoSchedule.stop();

        await sleep(1200);
        expect(jobHandler.count).toBe(1);
      });

      it('does not execute a job that was removed from mongo', async () => {
        await mongoSchedule.define(cronJob);
        await mongoSchedule.start();

        await waitFor(() => expect(jobHandler.count).toBe(1));
        await jobRepository.delete();
        await sleep(1200);

        expect(jobHandler.count).toBe(1);
      });

      it('updates maxRunning and concurrency from mongo', async () => {
        await mongoSchedule.define(cronJob);

        const updatedConcurrency = 5;
        const updatedMaxRunning = 10;
        await jobRepository.updateOne(
          { name: cronJob.name },
          {
            $set: {
              concurrency: updatedConcurrency,
              maxRunning: updatedMaxRunning,
            },
          },
        );

        await waitFor(async () => {
          const updatedJobs = await mongoSchedule.list();
          expect(updatedJobs[0]?.concurrency).toEqual(updatedConcurrency);
          expect(updatedJobs[0]?.maxRunning).toEqual(updatedMaxRunning);
        });

        await mongoSchedule.start();

        await waitFor(() => expect(jobHandler.count).toBe(updatedConcurrency));
      });
    });

    describe('several jobs', () => {
      let jobHandler1: TestJobHandler;
      let jobHandler2: TestJobHandler;
      let job1: MomoJob;
      let job2: MomoJob;

      const interval = 300;

      beforeEach(() => {
        jobHandler1 = createTestJobHandler();
        jobHandler2 = createTestJobHandler();
        job1 = createTestIntervalJob(jobHandler1, {
          interval,
          firstRunAfter: 0,
        });
        job2 = createTestIntervalJob(jobHandler2, {
          interval,
          firstRunAfter: 0,
        });
      });

      it('executes and stops with two jobs', async () => {
        await mongoSchedule.define(job1);
        await mongoSchedule.define(job2);

        await mongoSchedule.start();

        await waitFor(() => {
          expect(jobHandler1.count).toBe(1);
          expect(jobHandler2.count).toBe(1);
        });

        await mongoSchedule.stop();

        await sleep(interval + 100);
        expect(jobHandler1.count).toBe(1);
        expect(jobHandler2.count).toBe(1);
      });

      it('cancels all jobs', async () => {
        await mongoSchedule.define(job1);
        await mongoSchedule.define(job2);

        await mongoSchedule.start();

        await waitFor(() => {
          expect(jobHandler1.count).toBe(1);
          expect(jobHandler2.count).toBe(1);
        });

        await mongoSchedule.cancel();

        await sleep(interval + 100);
        expect(jobHandler1.count).toBe(1);
        expect(jobHandler2.count).toBe(1);
      });

      it('removes all jobs', async () => {
        await mongoSchedule.define(job1);
        await mongoSchedule.define(job2);

        await mongoSchedule.start();

        await waitFor(() => {
          expect(jobHandler1.count).toBe(1);
          expect(jobHandler2.count).toBe(1);
        });

        await mongoSchedule.remove();

        await sleep(interval + 100);
        expect(jobHandler1.count).toBe(1);
        expect(jobHandler2.count).toBe(1);

        const jobs = await jobRepository.find();
        expect(jobs).toHaveLength(0);
      });
    });

    describe('long running interval jobs', () => {
      vi.setConfig({ testTimeout: 10_000 });

      let jobHandler: TestJobHandler;
      let job: MomoJob;

      const interval = 300;

      beforeEach(() => {
        jobHandler = createTestJobHandler(1250);
        job = createTestIntervalJob(jobHandler, {
          interval,
          firstRunAfter: 0,
        });
      });

      it('executes a long running job', async () => {
        await mongoSchedule.define(job);

        await mongoSchedule.start();
        await waitFor(
          () => expect(jobHandler.count).toBe(1),
          jobHandler.duration + interval,
        );

        const { executionInfo } = await waitFor(async () => {
          const savedJobs = await jobRepository.find({ name: job.name });
          expect(savedJobs[0]?.executionInfo?.lastFinished).toBeDefined();
          return savedJobs[0]!;
        });

        expect(executionInfo).toBeDefined();
        if (!executionInfo) throw new Error('should be defined');
        const duration =
          DateTime.fromISO(executionInfo.lastFinished).toMillis() -
          DateTime.fromISO(executionInfo.lastStarted).toMillis();
        expect(duration).toBeGreaterThan(1000);
      });

      it('does not start a long running job twice that should not run in parallel', async () => {
        await mongoSchedule.define({ ...job, maxRunning: 1 });

        await mongoSchedule.start();

        await waitFor(
          () => expect(jobHandler.count).toBe(1),
          jobHandler.duration + 100,
        );

        await mongoSchedule.stop();

        await sleep(jobHandler.duration);
        expect(jobHandler.count).toBe(1);
      });

      it('respects maxRunning', async () => {
        await mongoSchedule.define({ ...job, maxRunning: 2 });

        await mongoSchedule.start();

        await sleep(100);
        const runningDuringFirstInterval =
          await schedulesRepository.countRunningExecutions(job.name);
        expect(runningDuringFirstInterval).toBe(1);

        await sleep(interval);
        const runningDuringSecondInterval =
          await schedulesRepository.countRunningExecutions(job.name);
        expect(runningDuringSecondInterval).toBe(2);

        await sleep(interval);
        const runningDuringThirdInterval =
          await schedulesRepository.countRunningExecutions(job.name);
        expect(runningDuringThirdInterval).toBe(2);

        await mongoSchedule.stop();

        const running = await schedulesRepository.countRunningExecutions(
          job.name,
        );
        expect(running).toBe(0);
      });

      it('starts job twice if maxRunning is set to 0 (no max, default)', async () => {
        await mongoSchedule.define(job);

        await mongoSchedule.start();

        await waitFor(async () => {
          const running = await schedulesRepository.countRunningExecutions(
            job.name,
          );
          expect(running).toBe(2);
        });
      });

      it('executes a job that is removed from mongo during execution', async () => {
        await mongoSchedule.define(job);

        await mongoSchedule.start();

        await waitFor(async () => {
          const running = await schedulesRepository.countRunningExecutions(
            job.name,
          );
          expect(running).toBe(1);
        }, interval + 100);

        await jobRepository.delete();

        await waitFor(async () => {
          expect(await jobRepository.find({ name: job.name })).toHaveLength(0);
        }, jobHandler.duration);
      });

      it('reports error when job is removed from mongo between scheduling and executing it', async () => {
        await mongoSchedule.define(job);

        await mongoSchedule.start();

        await jobRepository.delete();

        await waitFor(() => {
          expect(receivedError).toEqual({
            message: 'job not found, skip execution',
            type: MomoErrorType.executeJob,
            data: { name: job.name },
            error: momoError.jobNotFound,
          });
        });
      });

      it('stopped job does not decrease execution count', async () => {
        await mongoSchedule.define(job);

        await mongoSchedule.start();

        await waitFor(async () => {
          const running = await schedulesRepository.countRunningExecutions(
            job.name,
          );
          expect(running).toBe(1);
        }, interval + 100);

        await mongoSchedule.stop();

        const running = await schedulesRepository.countRunningExecutions(
          job.name,
        );
        expect(running).toBe(0);

        await sleep(jobHandler.duration + interval);
        expect(jobHandler.count).toBe(1);

        const running2 = await schedulesRepository.countRunningExecutions(
          job.name,
        );
        expect(running2).toBe(0);
      });
    });

    describe('long running cron jobs', () => {
      vi.setConfig({ testTimeout: 10_000 });

      let jobHandler: TestJobHandler;
      let job: MomoJob;

      beforeEach(() => {
        jobHandler = createTestJobHandler(3200);
        job = createTestCronJob(jobHandler, { cronSchedule: '*/1 * * * * *' });
      });

      it('executes a long running job', async () => {
        await mongoSchedule.define(job);

        await mongoSchedule.start();
        await waitFor(
          () => expect(jobHandler.count).toBe(1),
          jobHandler.duration + 1000,
        );

        const { executionInfo } = await waitFor(async () => {
          const savedJobs = await jobRepository.find({ name: job.name });
          expect(savedJobs[0]?.executionInfo?.lastFinished).toBeDefined();
          return savedJobs[0]!;
        });

        expect(executionInfo).toBeDefined();
        if (!executionInfo) throw new Error('should be defined');
        const duration =
          DateTime.fromISO(executionInfo.lastFinished).toMillis() -
          DateTime.fromISO(executionInfo.lastStarted).toMillis();
        expect(duration).toBeGreaterThan(3000);
      });

      it('does not start twice a long running job that should not run in parallel', async () => {
        await mongoSchedule.define({ ...job, maxRunning: 1 });

        await mongoSchedule.start();
        await waitFor(
          () => expect(jobHandler.count).toBe(1),
          jobHandler.duration + 1000,
        );

        await mongoSchedule.stop();

        await sleep(jobHandler.duration);
        expect(jobHandler.count).toBe(1);
      });

      it('respects maxRunning', async () => {
        await mongoSchedule.define({ ...job, maxRunning: 2 });

        await mongoSchedule.start();

        await sleep(2200);
        const runningAfter2Sec =
          await schedulesRepository.countRunningExecutions(job.name);
        expect(runningAfter2Sec).toBe(2);

        await sleep(1000);
        const runningAfter3Sec =
          await schedulesRepository.countRunningExecutions(job.name);
        expect(runningAfter3Sec).toBe(2);

        await mongoSchedule.stop();

        const running = await schedulesRepository.countRunningExecutions(
          job.name,
        );
        expect(running).toBe(0);
      });

      it('start job twice if maxRunning is set to 0 (no max, default)', async () => {
        await mongoSchedule.define(job);

        await mongoSchedule.start();

        await waitFor(async () => {
          const running = await schedulesRepository.countRunningExecutions(
            job.name,
          );
          expect(running).toBe(2);
        });
      });

      it('executes a job that is removed from mongo during execution', async () => {
        await mongoSchedule.define(job);

        await mongoSchedule.start();

        await waitFor(async () => {
          const running = await schedulesRepository.countRunningExecutions(
            job.name,
          );
          expect(running).toBe(1);
        }, 1000);

        await jobRepository.delete();

        await waitFor(async () => {
          expect(await jobRepository.find({ name: job.name })).toHaveLength(0);
        }, jobHandler.duration);
      });

      it('reports error when job is removed from mongo between scheduling and executing it', async () => {
        await mongoSchedule.define(job);

        await mongoSchedule.start();

        await jobRepository.delete();

        await waitFor(() => {
          expect(receivedError).toEqual({
            message: 'job not found, skip execution',
            type: MomoErrorType.executeJob,
            data: { name: job.name },
            error: momoError.jobNotFound,
          });
        });
      });

      it('stopped job does not decrease execution count', async () => {
        await mongoSchedule.define(job);

        await mongoSchedule.start();

        await waitFor(async () => {
          const running = await schedulesRepository.countRunningExecutions(
            job.name,
          );
          expect(running).toBe(1);
        }, 1200);

        await mongoSchedule.stop();

        const running = await schedulesRepository.countRunningExecutions(
          job.name,
        );
        expect(running).toBe(0);

        await sleep(jobHandler.duration + 1000);
        expect(jobHandler.count).toBe(1);

        const running2 = await schedulesRepository.countRunningExecutions(
          job.name,
        );
        expect(running2).toBe(0);
      });
    });

    describe('concurrent job', () => {
      let jobHandler: TestJobHandler;
      let job: MomoJob;

      const interval = 300;

      beforeEach(() => {
        jobHandler = createTestJobHandler(5000);
        job = {
          ...createTestIntervalJob(jobHandler, {
            interval,
            firstRunAfter: 0,
          }),
          concurrency: 3,
        };
      });

      it('executes concurrent job', async () => {
        await mongoSchedule.define(job);

        await mongoSchedule.start();

        await waitFor(async () => {
          const running = await schedulesRepository.countRunningExecutions(
            job.name,
          );
          expect(running).toBe(job.concurrency);
        }, interval + 100);
      });
    });

    describe('job parameters', () => {
      let intervalJob: TypedMomoJob<IntervalSchedule>;

      const interval = 300;

      beforeEach(() => {
        intervalJob = {
          handler: vi.fn(),
          name: 'test',
          schedule: { interval, firstRunAfter: 0 },
          concurrency: 3,
        };
      });

      it('executes job without parameters', async () => {
        await mongoSchedule.define(intervalJob);

        await mongoSchedule.start();

        await waitFor(async () => {
          expect(intervalJob.handler).toHaveBeenCalledWith(undefined);
        }, interval + 100);
      });

      it('executes job with parameters', async () => {
        const parameters = { test: 'hi there', aNumber: 5 };
        await mongoSchedule.define({ ...intervalJob, parameters });

        await mongoSchedule.start();

        await waitFor(async () => {
          expect(intervalJob.handler).toHaveBeenCalledWith(parameters);
        }, interval + 100);
      });
    });
  });

  describe('with short ping interval', () => {
    vi.setConfig({ testTimeout: 10_000 });

    let jobHandler: TestJobHandler;
    let job: MomoJob;

    const jobScheduleInterval = 300;
    const pingIntervalMs = 200;

    beforeEach(async () => {
      mongoSchedule = await MongoSchedule.connect({
        pingIntervalMs,
        scheduleName,
        url: mongo.getUri(),
      });

      // since we have no access to momo's connection to mongo, create our own to access mongo during the tests
      connection = await Connection.create(
        { url: mongo.getUri() },
        0,
        mongoSchedule.id(),
        scheduleName,
      );
      jobRepository = connection.getJobRepository();
      schedulesRepository = connection.getSchedulesRepository();

      initLoggingForTests(mongoSchedule);

      mongoSchedule.on('error', (error) => {
        receivedError = error;
      });

      jobHandler = createTestJobHandler(400);
      job = createTestIntervalJob(jobHandler, {
        interval: jobScheduleInterval,
        firstRunAfter: 0,
      });
    });

    it('respects maxRunning if job runs longer than ping interval', async () => {
      await mongoSchedule.define({ ...job, maxRunning: 1 });

      await mongoSchedule.start();

      await sleep(100);
      const runningDuringFirstJobScheduleInterval =
        await schedulesRepository.countRunningExecutions(job.name);
      expect(runningDuringFirstJobScheduleInterval).toBe(1);

      await sleep(jobScheduleInterval);
      const runningDuringSecondJobScheduleInterval =
        await schedulesRepository.countRunningExecutions(job.name);
      expect(runningDuringSecondJobScheduleInterval).toBe(1);

      // verify that schedule pinged during the test
      const schedule = await schedulesRepository.findOne({
        name: scheduleName,
      });
      expect(schedule?.lastAlive).toBeGreaterThan(
        Date.now() - pingIntervalMs - 100,
      );
    });

    it('stops jobs when another instance takes over and restarts them when it becomes active again', async () => {
      // collect only errors of this test's schedule: a job of the previous test may still finish after its schedule
      // was disconnected and report an error to the shared receivedError
      const errors: MomoErrorEvent[] = [];
      mongoSchedule.on('error', (error) => errors.push(error));
      const quickJobHandler = createTestJobHandler(10);
      await mongoSchedule.define(
        createTestIntervalJob(quickJobHandler, {
          interval: 100,
          firstRunAfter: 0,
        }),
      );
      await mongoSchedule.start();
      await waitFor(() => expect(quickJobHandler.count).toBeGreaterThan(0));
      expect(mongoSchedule.count(true)).toBe(1);

      // another instance takes over and stays alive
      await schedulesRepository.updateOne(
        { name: scheduleName },
        {
          $set: {
            scheduleId: 'other instance',
            lastAlive: Date.now() + 60_000,
            executions: {},
          },
        },
      );
      await waitFor(() => expect(mongoSchedule.count(true)).toBe(0));
      const countAfterTakeover = quickJobHandler.count;
      await sleep(3 * pingIntervalMs);
      expect(quickJobHandler.count).toBe(countAfterTakeover);

      // the other instance dies, this one takes over again
      await schedulesRepository.updateOne(
        { name: scheduleName },
        { $set: { lastAlive: 0 } },
      );
      await waitFor(() => expect(mongoSchedule.count(true)).toBe(1));
      await waitFor(() =>
        expect(quickJobHandler.count).toBeGreaterThan(countAfterTakeover),
      );
      expect(errors).toEqual([]);
    });
  });
});
