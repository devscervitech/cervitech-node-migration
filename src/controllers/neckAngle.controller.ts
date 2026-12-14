import AppUser from '../models/AppUser';
import { Utils } from '../utils/utils';
// user.controller.ts
import { Request, Response } from 'express';
import { getApiResponseMessages, ApiResponseStatus } from '../utils/apiResponse';
import { NeckAngleService } from '../services/appUserServices/neckAngle.service';
import { logger } from '../utils/logger';
import { AuthenticatedRequest } from '../middlewares/auth.middleware';
import { NeckAngleModel } from '../models/NeckAngle';
import { JobScheduler } from '../services/JobScheduler';
import { neckAngleBatchSchema } from '../validation/schemas/neckAngle.schema';

export class NeckAngleController {
  static async postBatchNeckAngleRecords(req: AuthenticatedRequest, res: Response): Promise<void> {
    const userId = req.user?.userId;

    if (!userId || req.user?.role !== 'APP_USER') {
      res.status(401).json({ statusCode: 401, message: 'Unauthorized', data: null });
      return;
    }

    const validation = neckAngleBatchSchema.validate(req.body, { abortEarly: false });
    if (validation.error) {
      logger.warn('Neck-angle batch rejected: invalid request body.', {
        userId,
        error: validation.error.message,
      });
      res.status(400).json({
        statusCode: 400,
        message: 'BadRequest',
        data: null,
        error: validation.error.message,
      });
      return;
    }
    // The validated value: angle and dateTimeRecorded are converted to a number
    // and a Date; clientRecordId and context are passed through unchanged.
    const model: NeckAngleModel = validation.value;

    try {
      const scopedModel: NeckAngleModel = {
        ...model,
        appUserId: userId,
      };
      for (const record of scopedModel.neckAngleRecords) record.appUserId = userId;
      logger.info('Neck-angle batch received.', { userId, recordCount: scopedModel.neckAngleRecords.length });
      const data = await NeckAngleService.postBatchNeckAngleRecordAsync(scopedModel);
      res.status(200).json({
        statusCode: 200,
        message: 'Successful',
        data,
      });
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error('Custom exception');
      logger.error(err);

      res.status(500).json({
        statusCode: 500,
        message: err.message,
        data: null,
      });
    }
  }

  static async getWeeklyNeckAngleAverages(req: Request, res: Response) {
    try {
      const records = req.body.records.map(
        (r: { dateTimeRecorded: string; [key: string]: any }) => ({
          ...r,
          dateTimeRecorded: new Date(r.dateTimeRecorded),
        })
      );
      if (!Array.isArray(records)) {
        return res.status(400).json({ error: 'records must be an array' });
      }
      const result = await NeckAngleService.getEachWeekOfTheMonthAverageNeckAngle(records);
      res.json(result);
    } catch (error: any) {
      res.status(500).json({ error: error.message });
    }
  }

  // static async sendPushNotificationMessageForAverageNeckAngle(req: Request, res: Response): Promise<void> {
  //   const responses = getApiResponseMessages();

  //   try {
  //     // Circle back to this later
  //     const data = await NeckAngleService.sendPushNotificationMessageForAverageNeckAngle();
  //     res.status(200).json({
  //       statusCode: responses[ApiResponseStatus.Successful],
  //       message: ApiResponseStatus.Successful,
  //       data,
  //     });
  //   } catch (error: unknown) {
  //     const err = error instanceof Error ? error : new Error('Custom error');
  //     logger.error(err);

  //     res.status(500).json({
  //       statusCode: responses[ApiResponseStatus.Failed],
  //       message: err.message,
  //       data: null,
  //     });
  //   }
  // }

  static async resetNotificationCount(req: AuthenticatedRequest, res: Response) {
    const userId = req.user?.userId;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    try {
      await JobScheduler.resetNotificationCount(userId);
      res.status(200).json({
        statusCode: 200,
        message: 'Notification count reset successfully',
        data: true,
      });
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error('Custom error');
      logger.error(err);

      res.status(500).json({
        statusCode: 500,
        message: err.message,
        data: null,
      });
    }
  }

  static async getCurrentDayAverageNeckAngleTextReport(req: Request, res: Response): Promise<void> {
    const { neckAngle } = req.query;

    if (!neckAngle || isNaN(Number(neckAngle))) {
      res.status(400).json({
        statusCode: 400,
        message: 'Valid neck angle is required',
        data: null,
      });
      return;
    }

    try {
      const report = Utils.currentDayAverageNeckAngleTextReport(Number(neckAngle));

      res.status(200).json({
        statusCode: 200,
        message: 'Text report generated successfully',
        data: {
          neckAngle: Number(neckAngle),
          report: report,
        },
      });
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error('Custom error');
      logger.error(err);

      res.status(500).json({
        statusCode: 500,
        message: err.message,
        data: null,
      });
    }
  }

  static async getWeeklyChartData(req: AuthenticatedRequest, res: Response) {
    try {
      const userId = req.user?.userId;
      if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized' });

      const data = await NeckAngleService.getWeeklyChartData(userId);
      return res.status(200).json({ success: true, message: 'Successful', data });
    } catch (err: any) {
      return res.status(400).json({ success: false, error: err.message });
    }
  }

  static async getUserNeckAngleStatistics(req: AuthenticatedRequest, res: Response) {
    try {
      const userId = req.user?.userId;
      if (!userId) return res.status(401).json({ success: false, error: 'Unauthorized' });

      const data = await NeckAngleService.computeNeckAngleParameters(userId);
      return res.status(200).json({ success: true, message: 'Successful', data });
    } catch (err: any) {
      return res.status(400).json({ success: false, error: err.message });
    }
  }
}
