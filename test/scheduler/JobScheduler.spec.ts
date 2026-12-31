import { ObjectId, type WithId } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DeepMockProxy, mockDeep } from 'vitest-mock-extended';
import { JobExecutor } from '../../src/executor/JobExecutor.js';
import { ExecutionStatus, MomoErrorType, momoError } from '../../src/index.js';
import {
  type JobDefinition,
  type ParsedIntervalSchedule,
  toJobDefinition,
} from '../../src/job/Job.js';
import type { CronSchedule, NeverSchedule } from '../../src/job/MomoJob.js';
import type { JobEntity } from '../../src/repository/JobEntity.js';
import type { JobRepository } from '../../src/repository/JobRepository.js';
import type { SchedulesRepository } from '../../src/repository/SchedulesRepository.js';
import { JobScheduler } from '../../src/scheduler/JobScheduler.js';
import { loggerForTests } from '../utils/logging.js';
import { matchObject } from '../utils/matchers.js';

describe('JobScheduler', () => {
  const debugFn = vi.fn();
  const errorFn = vi.fn();

  let schedulesRepositoryMock: DeepMockProxy<SchedulesRepository>;
  let jobRepositoryMock: DeepMockProxy<JobRepository>;
  let jobExecutorMock: DeepMockProxy<JobExecutor>;
  let jobScheduler: JobScheduler;

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00.500Z') });
    schedulesRepositoryMock = mockDeep<SchedulesRepository>();
    jobRepositoryMock = mockDeep<JobRepository>();
    jobExecutorMock = mockDeep<JobExecutor>();
    jobExecutorMock.execute.mockResolvedValue({
      status: ExecutionStatus.finished,
    });
  });

  afterEach(async () => {
    await jobScheduler.stop();
    vi.useRealTimers();
  });

  function createJob<
    Schedule extends ParsedIntervalSchedule | CronSchedule | NeverSchedule,
  >(job: JobDefinition<Schedule>): JobDefinition<Schedule> {
    jobScheduler = new JobScheduler(
      job.name,
      jobExecutorMock,
      schedulesRepositoryMock,
      jobRepositoryMock,
      loggerForTests(errorFn, debugFn),
    );
    const jobEntity: WithId<JobEntity> = {
      ...toJobDefinition(job),
      _id: new ObjectId(),
    };
    jobRepositoryMock.findOne
      .calledWith(matchObject({ name: job.name }))
      .mockResolvedValue(jobEntity);
    schedulesRepositoryMock.countRunningExecutions
      .calledWith(job.name)
      .mockResolvedValue(0);
    return job;
  }

  function createNeverJob(
    partialJob: Partial<JobDefinition<NeverSchedule>> = {},
  ): JobDefinition<NeverSchedule> {
    const job: JobDefinition<NeverSchedule> = {
      name: 'never job',
      schedule: { interval: 'never' },
      concurrency: 1,
      maxRunning: 0,
      ...partialJob,
    };
    return createJob(job);
  }

  function createIntervalJob(
    partialJob: Partial<JobDefinition<ParsedIntervalSchedule>> = {},
  ): JobDefinition<ParsedIntervalSchedule> {
    const job = {
      name: 'interval job',
      schedule: {
        interval: '1 second',
        parsedInterval: 1000,
        firstRunAfter: 1000,
        parsedFirstRunAfter: 1000,
      },
      concurrency: 1,
      maxRunning: 0,
      ...partialJob,
    };
    return createJob(job);
  }

  function createCronJob(
    partialJob: Partial<JobDefinition<CronSchedule>> = {},
  ): JobDefinition<CronSchedule> {
    return createJob({
      name: 'cron job',
      schedule: { cronSchedule: '*/1 * * * * *' },
      concurrency: 1,
      maxRunning: 0,
      ...partialJob,
    });
  }

  describe('single never job', () => {
    it('does not start "never" job', async () => {
      const job = createNeverJob();
      await jobScheduler.start();

      expect(debugFn).toHaveBeenCalledWith(
        "do not start job specified to run 'never'",
        { name: job.name },
      );
    });
  });

  describe('single interval job', () => {
    it('executes a job', async () => {
      createIntervalJob();
      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1100);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(1);
    });

    it('executes a job with the desired parameters', async () => {
      createIntervalJob({ parameters: { foo: 'bar' } });
      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1100);
      expect(jobExecutorMock.execute).toHaveBeenCalledWith(expect.anything(), {
        foo: 'bar',
      });
    });

    it('executes a job with firstRunAfter=0 immediately', async () => {
      createIntervalJob({
        schedule: {
          interval: '1 second',
          parsedInterval: 60_000,
          firstRunAfter: 0,
          parsedFirstRunAfter: 0,
        },
      });

      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(100);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(1);
    });

    it('stops a job', async () => {
      createIntervalJob();
      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1100);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(1);

      await jobScheduler.stop();

      await vi.advanceTimersByTimeAsync(1100);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(1);
    });

    it('returns job description', async () => {
      const job = createIntervalJob();

      const jobDescription = await jobScheduler.getJobDescription();
      expect(jobDescription).toEqual({
        name: job.name,
        schedule: {
          firstRunAfter: 1000,
          interval: '1 second',
        },
        concurrency: job.concurrency,
        maxRunning: job.maxRunning,
      });
    });

    it('returns job description for started job', async () => {
      const job = createIntervalJob();
      await jobScheduler.start();

      const jobDescription = await jobScheduler.getJobDescription();
      expect(jobDescription).toEqual({
        name: job.name,
        concurrency: job.concurrency,
        maxRunning: job.maxRunning,
        schedule: {
          firstRunAfter: 1000,
          interval: '1 second',
        },
        schedulerStatus: {
          schedule: {
            firstRunAfter: 1000,
            interval: '1 second',
          },
          running: 0,
        },
      });
    });
  });

  describe('single cron job', () => {
    it('executes a job', async () => {
      createCronJob();
      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1000);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(1);
    });

    it('executes a job with the desired parameters', async () => {
      createCronJob({ parameters: { foo: 'bar' } });
      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1000);
      expect(jobExecutorMock.execute).toHaveBeenCalledWith(expect.anything(), {
        foo: 'bar',
      });
    });

    it('stops a job', async () => {
      createCronJob();
      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1000);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(1);

      await jobScheduler.stop();

      await vi.advanceTimersByTimeAsync(1000);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(1);
    });

    it('returns job description', async () => {
      const job = createCronJob();

      const jobDescription = await jobScheduler.getJobDescription();
      expect(jobDescription).toEqual({
        name: job.name,
        concurrency: job.concurrency,
        maxRunning: job.maxRunning,
        schedule: { cronSchedule: '*/1 * * * * *' },
      });
    });

    it('returns job description for started job', async () => {
      const job = createCronJob();
      await jobScheduler.start();

      const jobDescription = await jobScheduler.getJobDescription();
      expect(jobDescription).toEqual({
        name: job.name,
        concurrency: job.concurrency,
        maxRunning: job.maxRunning,
        schedule: { cronSchedule: '*/1 * * * * *' },
        schedulerStatus: { schedule: job.schedule, running: 0 },
      });
    });
  });

  describe('error cases', () => {
    const timeout = 100;

    it('reports error when job was removed before scheduling', async () => {
      const job = createIntervalJob();
      jobRepositoryMock.findOne
        .calledWith(matchObject({ name: job.name }))
        .mockResolvedValue(undefined);

      await jobScheduler.start();

      expect(errorFn).toHaveBeenCalledWith(
        'cannot schedule job',
        MomoErrorType.scheduleJob,
        { name: job.name },
        momoError.jobNotFound,
      );
    });

    it('reports unexpected error with mongo', async () => {
      const job = createIntervalJob();
      await jobScheduler.start();

      const error = new Error('something unexpected happened');
      jobRepositoryMock.findOne
        .calledWith(matchObject({ name: job.name }))
        .mockRejectedValue(error);

      await vi.advanceTimersByTimeAsync(1100);

      expect(errorFn).toHaveBeenCalledWith(
        'an unexpected error occurred while executing job',
        MomoErrorType.executeJob,
        { name: job.name },
        error,
      );

      expect(jobScheduler.getUnexpectedErrorCount()).toBe(1);
    });

    it('reports unexpected error with job execution', async () => {
      createIntervalJob();

      const error = new Error('Boom');
      jobExecutorMock.execute.mockRejectedValue(error);

      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1500);

      expect(errorFn).toHaveBeenCalledWith(
        'an unexpected error occurred while executing job',
        MomoErrorType.executeJob,
        { name: 'interval job' },
        error,
      );
    });

    it('reports error and restarts job after timeout due to unexpected error', async () => {
      const job = createIntervalJob({ timeout });

      jobExecutorMock.execute.mockRejectedValue(new Error('Boom'));

      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1500);

      expect(errorFn).toHaveBeenCalledWith(
        'timeout reached, restarting job now',
        MomoErrorType.executeJob,
        {
          name: job.name,
        },
      );

      await vi.advanceTimersByTimeAsync(1000);

      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(2);
    });

    it('reports error and restarts job after timeout due to unexpected error in one of the multiple job instances', async () => {
      const job = createIntervalJob({ timeout, concurrency: 2, maxRunning: 2 });

      jobExecutorMock.execute
        .mockResolvedValueOnce({ status: ExecutionStatus.finished })
        .mockRejectedValueOnce(new Error('Boom'));

      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1500);

      expect(errorFn).toHaveBeenCalledWith(
        'timeout reached, restarting job now',
        MomoErrorType.executeJob,
        {
          name: job.name,
        },
      );

      await vi.advanceTimersByTimeAsync(1000);

      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(4);
    });
  });

  describe('concurrent interval job', () => {
    it('executes job thrice', async () => {
      createIntervalJob({ concurrency: 3, maxRunning: 3 });
      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1100);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(3);
    });

    it('executes job when no maxRunning is set', async () => {
      const job = createIntervalJob({ maxRunning: 0, concurrency: 3 });
      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(2100);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(
        2 * job.concurrency,
      );
    });

    it('executes job only twice if it is already running', async () => {
      const job = createIntervalJob({ concurrency: 3, maxRunning: 3 });
      schedulesRepositoryMock.countRunningExecutions
        .calledWith(job.name)
        .mockResolvedValue(1);

      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1100);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(2);
    });
  });

  describe('concurrent cron job', () => {
    it('executes job thrice', async () => {
      createCronJob({ concurrency: 3, maxRunning: 3 });
      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1000);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(3);
    });

    it('executes job when no maxRunning is set', async () => {
      const job = createCronJob({ maxRunning: 0, concurrency: 3 });
      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(2000);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(
        2 * job.concurrency,
      );
    });

    it('executes job only twice if it is already running', async () => {
      const job = createCronJob({ concurrency: 3, maxRunning: 3 });
      schedulesRepositoryMock.countRunningExecutions
        .calledWith(job.name)
        .mockResolvedValue(1);

      await jobScheduler.start();

      await vi.advanceTimersByTimeAsync(1000);
      expect(jobExecutorMock.execute).toHaveBeenCalledTimes(2);
    });
  });

  describe('executeOnce', () => {
    it('returns failed and counts an unexpected error when the execution rejects', async () => {
      const job = createIntervalJob();
      const error = new Error('database unavailable');
      jobExecutorMock.execute.mockRejectedValue(error);

      const result = await jobScheduler.executeOnce();

      expect(result).toEqual({ status: ExecutionStatus.failed });
      expect(jobScheduler.getUnexpectedErrorCount()).toBe(1);
      expect(errorFn).toHaveBeenCalledWith(
        'an unexpected error occurred while executing job',
        MomoErrorType.executeJob,
        { name: job.name },
        error,
      );
    });
  });

  describe('restart', () => {
    it('keeps releasing running executions after the job was restarted', async () => {
      const job = createIntervalJob({ maxRunning: 1 });
      schedulesRepositoryMock.addExecution.mockResolvedValue({
        added: true,
        running: 1,
      });
      const handler = vi.fn();
      jobScheduler = new JobScheduler(
        job.name,
        new JobExecutor(
          handler,
          schedulesRepositoryMock,
          jobRepositoryMock,
          loggerForTests(errorFn, debugFn),
        ),
        schedulesRepositoryMock,
        jobRepositoryMock,
        loggerForTests(errorFn, debugFn),
      );

      await jobScheduler.start();
      await jobScheduler.stop();
      await jobScheduler.start();
      await vi.advanceTimersByTimeAsync(1100);

      expect(handler).toHaveBeenCalledTimes(1);
      expect(schedulesRepositoryMock.removeExecution).toHaveBeenCalledTimes(1);
      expect(schedulesRepositoryMock.removeExecution).toHaveBeenCalledWith(
        job.name,
      );
    });

    it('does not restart the job after a timeout if it was stopped in the meantime', async () => {
      createIntervalJob({ timeout: 100 });
      jobExecutorMock.execute.mockRejectedValueOnce(new Error('Boom'));

      await jobScheduler.start();
      await vi.advanceTimersByTimeAsync(1050);
      await jobScheduler.stop();
      await vi.advanceTimersByTimeAsync(5000);

      expect(errorFn).not.toHaveBeenCalledWith(
        'timeout reached, restarting job now',
        expect.anything(),
        expect.anything(),
      );
      expect(jobScheduler.isStarted()).toBe(false);
    });
  });
});
