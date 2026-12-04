import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  vi,
} from 'vitest';
import { type DeepMockProxy, mockDeep } from 'vitest-mock-extended';

import { MomoErrorType } from '../../src/index.js';
import type { SchedulesRepository } from '../../src/repository/SchedulesRepository.js';
import { SchedulePing } from '../../src/schedule/SchedulePing.js';
import { sleep } from '../utils/sleep.js';

describe('SchedulePing', () => {
  const interval = 1000;
  const logData = { name: 'name', scheduleId: 'scheduleId' };
  let error: Mock;

  let schedulesRepositoryMock: DeepMockProxy<SchedulesRepository>;
  let schedulePing: SchedulePing;
  let startAllJobs: Mock;
  let stopAllJobs: Mock;

  beforeEach(() => {
    startAllJobs = vi.fn();
    stopAllJobs = vi.fn();
    schedulesRepositoryMock = mockDeep<SchedulesRepository>();
    error = vi.fn();
    schedulePing = new SchedulePing(
      schedulesRepositoryMock,
      { debug: vi.fn(), error },
      interval,
      startAllJobs,
      stopAllJobs,
    );
  });

  afterEach(async () => schedulePing.stop());

  it('starts, pings, cleans and stops', async () => {
    schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);
    await schedulePing.start();

    expect(startAllJobs).toHaveBeenCalledTimes(1);
    expect(schedulesRepositoryMock.setActiveSchedule).toHaveBeenCalledTimes(1);

    await sleep(1.1 * interval);
    expect(startAllJobs).toHaveBeenCalledTimes(1);
    expect(schedulesRepositoryMock.setActiveSchedule).toHaveBeenCalledTimes(2);

    await schedulePing.stop();
    await sleep(interval);

    expect(schedulesRepositoryMock.setActiveSchedule).toHaveBeenCalledTimes(2);
    expect(schedulesRepositoryMock.deleteOne).toHaveBeenCalledTimes(1);
  });

  it('handles mongo errors', async () => {
    schedulesRepositoryMock.getLogData.mockReturnValue(logData);
    const message = 'I am an error that should be caught';
    schedulesRepositoryMock.setActiveSchedule.mockRejectedValue({
      message,
    } as Error);

    await schedulePing.start();

    expect(schedulesRepositoryMock.setActiveSchedule).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      'Pinging or cleaning the Schedules repository failed',
      MomoErrorType.internal,
      logData,
      { message },
    );
  });

  it('retries failed pings if configured', async () => {
    const schedulePingWithRetries = new SchedulePing(
      schedulesRepositoryMock,
      { debug: vi.fn(), error },
      10,
      startAllJobs,
      stopAllJobs,
      3,
      1,
    );

    try {
      schedulesRepositoryMock.getLogData.mockReturnValue(logData);
      const message = 'I am an error that should lead to a retry';
      schedulesRepositoryMock.setActiveSchedule.mockRejectedValue({
        message,
      } as Error);

      await schedulePingWithRetries.start();

      expect(schedulesRepositoryMock.setActiveSchedule).toHaveBeenCalledTimes(
        3,
      );
      expect(error).toHaveBeenCalledWith(
        'Pinging or cleaning the Schedules repository failed',
        MomoErrorType.internal,
        logData,
        { message },
      );
    } finally {
      await schedulePingWithRetries.stop();
    }
  });

  it('does not start any jobs for inactive schedule', async () => {
    await schedulePing.start();

    expect(startAllJobs).not.toHaveBeenCalled();
  });

  it('does not start any jobs if setting active schedule fails', async () => {
    schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(false);

    await schedulePing.start();

    expect(startAllJobs).not.toHaveBeenCalled();
  });

  it('becomes active when other schedule dies', async () => {
    await schedulePing.start();

    expect(startAllJobs).toHaveBeenCalledTimes(0);

    // other schedule dies, this one becomes active
    schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);

    await sleep(1.1 * interval);
    expect(startAllJobs).toHaveBeenCalledTimes(1);
  });

  it('handles job start taking longer than interval', async () => {
    startAllJobs.mockImplementation(async () => sleep(2 * interval));
    schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);

    await schedulePing.start();
    expect(startAllJobs).toHaveBeenCalledTimes(1);

    await sleep(1.1 * interval);
    expect(startAllJobs).toHaveBeenCalledTimes(1);

    await schedulePing.stop();

    await sleep(interval);
    expect(startAllJobs).toHaveBeenCalledTimes(1);
    expect(schedulesRepositoryMock.deleteOne).toHaveBeenCalledTimes(1);
  });

  describe('lifecycle', () => {
    it('stops all jobs when this schedule loses its active state and restarts them when it becomes active again', async () => {
      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);
      await schedulePing.start();
      expect(startAllJobs).toHaveBeenCalledTimes(1);

      // another instance took over
      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(false);
      await sleep(1.1 * interval);
      expect(stopAllJobs).toHaveBeenCalledTimes(1);

      // still not active: jobs are not stopped again
      await sleep(interval);
      expect(stopAllJobs).toHaveBeenCalledTimes(1);

      // the other instance died, this one takes over again
      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);
      await sleep(interval);
      expect(startAllJobs).toHaveBeenCalledTimes(2);
    });

    it('retries starting jobs with the next ping if starting failed', async () => {
      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);
      startAllJobs.mockRejectedValueOnce(new Error('start failed'));

      await schedulePing.start();
      expect(startAllJobs).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledTimes(1);

      await sleep(1.1 * interval);
      expect(startAllJobs).toHaveBeenCalledTimes(2);

      await sleep(interval);
      expect(startAllJobs).toHaveBeenCalledTimes(2);
    });

    it('stops jobs that were partially started when this schedule loses its active state', async () => {
      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);
      startAllJobs.mockRejectedValueOnce(new Error('start failed'));
      await schedulePing.start();

      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(false);
      await sleep(1.1 * interval);

      expect(stopAllJobs).toHaveBeenCalledTimes(1);
    });

    it('restarts all jobs when started again while running', async () => {
      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);
      await schedulePing.start();

      await schedulePing.start();

      expect(startAllJobs).toHaveBeenCalledTimes(2);
    });

    it('can be started again after it was stopped', async () => {
      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);
      await schedulePing.start();
      await schedulePing.stop();
      expect(stopAllJobs).toHaveBeenCalledTimes(1);

      await schedulePing.start();
      expect(startAllJobs).toHaveBeenCalledTimes(2);

      await sleep(1.1 * interval);
      expect(schedulesRepositoryMock.setActiveSchedule).toHaveBeenCalledTimes(
        3,
      );
    });

    it('waits for a running ping before stopping jobs and deleting the schedule', async () => {
      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(false);
      await schedulePing.start();

      let finishPing: (active: boolean) => void = () => undefined;
      schedulesRepositoryMock.setActiveSchedule.mockImplementation(
        async () =>
          new Promise<boolean>((resolve) => {
            finishPing = resolve;
          }),
      );
      await sleep(1.1 * interval); // the ping is now waiting for the database

      const stopped = schedulePing.stop();
      await sleep(10);
      expect(schedulesRepositoryMock.deleteOne).not.toHaveBeenCalled();

      finishPing(true); // the ping makes this schedule active and starts the jobs
      await stopped;

      expect(startAllJobs).toHaveBeenCalledTimes(1);
      expect(stopAllJobs).toHaveBeenCalledTimes(1);
      expect(schedulesRepositoryMock.deleteOne).toHaveBeenCalledTimes(1);
      expect(stopAllJobs.mock.invocationCallOrder[0]).toBeLessThan(
        schedulesRepositoryMock.deleteOne.mock.invocationCallOrder[0] ?? 0,
      );
    });

    it('does not restart manually stopped jobs when regaining the active state, until started again', async () => {
      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);
      await schedulePing.start();
      schedulePing.jobsStoppedManually();

      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(false);
      await sleep(1.1 * interval);
      schedulesRepositoryMock.setActiveSchedule.mockResolvedValue(true);
      await sleep(interval);

      expect(stopAllJobs).not.toHaveBeenCalled();
      expect(startAllJobs).toHaveBeenCalledTimes(1);

      await schedulePing.start();
      expect(startAllJobs).toHaveBeenCalledTimes(2);
    });
  });
});
