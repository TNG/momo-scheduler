import { DateTime } from 'luxon';
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { Connection } from '../../src/Connection.js';
import { type ExecutionInfo, ExecutionStatus } from '../../src/index.js';
import {
  type ParsedIntervalSchedule,
  toJobDefinition,
  tryToIntervalJob,
} from '../../src/job/Job.js';
import type { CronSchedule } from '../../src/job/MomoJob.js';
import type { JobEntity } from '../../src/repository/JobEntity.js';
import {
  JOB_NAME_INDEX,
  JOBS_COLLECTION_NAME,
  type JobRepository,
} from '../../src/repository/JobRepository.js';

describe('JobRepository', () => {
  const job = tryToIntervalJob({
    name: 'test job',
    schedule: { interval: 'one minute' },
    handler: () => undefined,
  })._unsafeUnwrap();
  const jobDefinition = toJobDefinition(job);

  let mongo: MongoMemoryServer;
  let connection: Connection;
  let jobRepository: JobRepository;

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    connection = await Connection.create(
      { url: mongo.getUri() },
      60_000,
      'schedule-id',
      'schedule',
    );
    jobRepository = connection.getJobRepository();
  });

  beforeEach(async () => jobRepository.delete());

  afterAll(async () => {
    await connection.disconnect();
    await mongo.stop();
  });

  describe('check', () => {
    const name = 'test';

    it('returns executionInfo', async () => {
      const executionInfo: ExecutionInfo = {
        lastStarted: DateTime.now().toISO(),
        lastFinished: DateTime.now().toISO(),
        lastResult: { status: ExecutionStatus.finished },
      };
      await jobRepository.save({ name, executionInfo } as JobEntity);

      const result = await jobRepository.check(name);

      expect(result).toEqual(executionInfo);
    });

    it('returns nothing if job not found', async () => {
      expect(await jobRepository.check(name)).toBeUndefined();
    });
  });

  describe('define', () => {
    it('saves a job', async () => {
      await jobRepository.define(job);

      expect(await jobRepository.find({ name: job.name })).toEqual([
        { ...jobDefinition, _id: expect.anything() },
      ]);
    });

    it('updates a job', async () => {
      await jobRepository.save(jobDefinition);

      const newSchedule = { ...job.schedule, interval: '2 minutes' };
      await jobRepository.define({ ...job, schedule: newSchedule });

      expect(await jobRepository.find({ name: job.name })).toEqual([
        { ...jobDefinition, schedule: newSchedule, _id: expect.anything() },
      ]);
    });

    it('does not allow two jobs with the same name', async () => {
      await jobRepository.save(jobDefinition);

      await expect(jobRepository.save(jobDefinition)).rejects.toMatchObject({
        code: 11000,
      });
    });

    it('creates a single job when the same job is defined concurrently', async () => {
      await Promise.all(
        Array.from({ length: 10 }, async () => jobRepository.define(job)),
      );

      expect(await jobRepository.find({ name: job.name })).toHaveLength(1);
    });
  });

  describe('createIndex', () => {
    let mongoClient: MongoClient;

    beforeAll(async () => {
      mongoClient = await MongoClient.connect(mongo.getUri());
    });

    afterAll(async () => mongoClient.close());

    async function restoreLegacyIndexes(): Promise<void> {
      const collection = mongoClient.db().collection(JOBS_COLLECTION_NAME);
      await collection.dropIndex(JOB_NAME_INDEX);
      await collection.createIndex({ name: 1 }, { name: 'job_name_index' });
    }

    async function indexes(): Promise<{ name: string; unique?: boolean }[]> {
      return mongoClient
        .db()
        .collection(JOBS_COLLECTION_NAME)
        .listIndexes()
        .toArray() as Promise<{ name: string; unique?: boolean }[]>;
    }

    afterEach(async () => {
      await jobRepository.delete();
      await jobRepository.createIndex();
    });

    it('migrates the legacy index and keeps only the latest of duplicate jobs', async () => {
      await restoreLegacyIndexes();
      const latest = {
        ...jobDefinition,
        executionInfo: {
          lastFinished: DateTime.now().toISO(),
        } as ExecutionInfo,
      };
      await jobRepository.save(jobDefinition);
      await jobRepository.save(latest);
      await jobRepository.save({ ...jobDefinition, name: 'other job' });

      await jobRepository.createIndex();

      expect(await jobRepository.find({ name: job.name })).toEqual([
        { ...latest, _id: expect.anything() },
      ]);
      expect(await jobRepository.find({ name: 'other job' })).toHaveLength(1);
      const indexNames = (await indexes()).map(({ name }) => name);
      expect(indexNames).toContain(JOB_NAME_INDEX);
      expect(indexNames).not.toContain('job_name_index');
      expect(
        (await indexes()).find(({ name }) => name === JOB_NAME_INDEX)?.unique,
      ).toBe(true);
    });

    it('keeps the first inserted of duplicate jobs that never finished', async () => {
      await restoreLegacyIndexes();
      const collection = mongoClient.db().collection(JOBS_COLLECTION_NAME);
      const { insertedId: first } = await collection.insertOne({
        ...jobDefinition,
      });
      await collection.insertOne({ ...jobDefinition });

      await jobRepository.createIndex();

      expect(await jobRepository.find({ name: job.name })).toEqual([
        expect.objectContaining({ _id: first }),
      ]);
    });

    it('can be called repeatedly', async () => {
      await jobRepository.createIndex();
      await jobRepository.createIndex();

      const indexNames = (await indexes()).map(({ name }) => name);
      expect(indexNames).toContain(JOB_NAME_INDEX);
    });
  });

  describe('list', () => {
    it('returns jobs', async () => {
      const job1: JobEntity<ParsedIntervalSchedule> = {
        name: 'job1',
        schedule: {
          interval: '1 minute',
          parsedInterval: 60_000,
          firstRunAfter: 0,
          parsedFirstRunAfter: 0,
        },
        executionInfo: {} as ExecutionInfo,
        concurrency: 1,
        maxRunning: 3,
      };
      const job2: JobEntity<CronSchedule> = {
        name: 'job2',
        schedule: {
          cronSchedule: '0 9 * * 1-5',
        },
        executionInfo: {} as ExecutionInfo,
        concurrency: 1,
        maxRunning: 0,
      };
      await jobRepository.save(job1);
      await jobRepository.save(job2);

      const jobs = await jobRepository.list();

      const { interval, firstRunAfter } = job1.schedule;

      expect(jobs).toEqual([
        {
          name: job1.name,
          schedule: { interval, firstRunAfter },
          concurrency: job1.concurrency,
          maxRunning: job1.maxRunning,
          executionInfo: {},
        },
        {
          name: job2.name,
          schedule: job2.schedule,
          concurrency: job2.concurrency,
          maxRunning: job2.maxRunning,
          executionInfo: {},
        },
      ]);
    });
  });

  describe('updateJob', () => {
    it('does not overwrite executionInfo', async () => {
      const savedJob = {
        ...jobDefinition,
        executionInfo: {
          lastStarted: DateTime.now().toISO(),
          lastFinished: DateTime.now().toISO(),
          lastResult: {
            status: ExecutionStatus.finished,
            handlerResult: 'I was executed',
          },
        },
      };
      await jobRepository.save(savedJob);

      await jobRepository.updateJob(job.name, {
        schedule: {
          interval: 'two minutes',
          firstRunAfter: 0,
          parsedInterval: 120_000,
          parsedFirstRunAfter: 0,
        },
      });

      const jobs = await jobRepository.find({ name: job.name });
      expect(jobs[0]?.executionInfo).toEqual(savedJob.executionInfo);
    });

    it('can update maxRunning to 0', async () => {
      const savedJob = toJobDefinition({ ...job, maxRunning: 3 });
      await jobRepository.save(savedJob);

      await jobRepository.updateJob(job.name, { maxRunning: 0 });

      const jobs = await jobRepository.find({ name: job.name });
      expect(jobs[0]?.maxRunning).toBe(0);
    });
  });
});
