// src/config/swagger.ts
import swaggerJSDoc from 'swagger-jsdoc';
import j2s from 'joi-to-swagger';
import {
  signupSchema,
  loginSchema,
  logoutSchema,
  appUserChangePasswordSchema,
  appUserProfileUpdateSchema,
  appUserResetPasswordSchema,
  appUserResetRequestSchema,
  appUserVerifyResetOtpSchema,
} from '../validation/schemas/auth.schema';
import { transactionSchema } from '../validation/schemas/transaction.schema';
import {
  createBackofficeUserSchema,
  updateBackofficeProfileSchema,
  updateBackofficeAccessSchema,
  backofficeLoginSchema,
  backofficeChangePasswordSchema,
  backofficeForgotPasswordSchema,
  backofficeVerifyResetOtpSchema,
  backofficeResetPasswordSchema,
} from '../validation/schemas/backOfficeUser.schema';
import { goalTurnOnSchema } from '../validation/schemas/goal.schema';
import { neckAngleBatchSchema } from '../validation/schemas/neckAngle.schema';
import { postureMonitoringSchema } from '../validation/schemas/postureMonitoring.schema';

// Request-body schemas are derived from the same Joi schemas the controllers
// validate against at runtime, so the docs can't drift from actual behavior.
function fromJoi(schema: Parameters<typeof j2s>[0]) {
  return j2s(schema).swagger;
}

const definition: swaggerJSDoc.OAS3Definition = {
  openapi: '3.0.3',
  info: {
    title: 'CerviTech API',
    version: '1.0.0',
    description:
      'Interactive reference for the CerviTech backend. Endpoints are documented via JSDoc comments in each route file.',
  },
  servers: [{ url: '/api/v1', description: 'Versioned API root' }],
  security: [{ bearerAuth: [] }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      SignupRequest: fromJoi(signupSchema),
      LoginRequest: fromJoi(loginSchema),
      LogoutRequest: fromJoi(logoutSchema),
      AppUserChangePasswordRequest: fromJoi(appUserChangePasswordSchema),
      AppUserProfileUpdateRequest: fromJoi(appUserProfileUpdateSchema),
      AppUserResetPasswordRequest: fromJoi(appUserResetPasswordSchema),
      AppUserResetRequest: fromJoi(appUserResetRequestSchema),
      AppUserVerifyResetOtpRequest: fromJoi(appUserVerifyResetOtpSchema),
      TransactionRequest: fromJoi(transactionSchema),
      TransactionEntitlementResponse: {
        type: 'object',
        description:
          'Result of a verified Google Play purchase. Contains no profile fields or device/push tokens.',
        required: [
          'transactionId',
          'status',
          'entitlementStatus',
          'hasPaid',
          'productId',
          'basePlanId',
          'expiryTime',
        ],
        properties: {
          transactionId: { type: 'string' },
          status: {
            type: 'integer',
            enum: [0, 1, 2],
            description: 'Transaction status: 0 Pending, 1 Completed, 2 Failed.',
          },
          entitlementStatus: { type: 'string', enum: ['entitled', 'pending', 'not_entitled'] },
          hasPaid: {
            type: 'boolean',
            description: "The user's premium flag after this request was processed.",
          },
          productId: {
            type: 'string',
            example: 'cervitech_premium_01',
            description: 'Play product ID reported by Google for the verified line item.',
          },
          basePlanId: {
            type: 'string',
            example: 'cervitech-123',
            description:
              'Base-plan ID submitted as subscriptionId and verified on the same line item.',
          },
          expiryTime: { type: 'string', format: 'date-time', nullable: true },
        },
      },
      TransactionErrorResponse: {
        type: 'object',
        properties: {
          error: { type: 'string' },
          code: { type: 'string', example: 'PURCHASE_BASE_PLAN_MISMATCH' },
        },
      },
      GoalTurnOnRequest: fromJoi(goalTurnOnSchema),
      NeckAngleBatchRequest: fromJoi(neckAngleBatchSchema),
      PostureMonitoringRequest: fromJoi(postureMonitoringSchema),
      // Returned by GET and PUT /users/me/posture-monitoring.
      PostureMonitoringPreferences: {
        type: 'object',
        required: ['postureMonitoringEnabled', 'timezone'],
        properties: {
          postureMonitoringEnabled: {
            type: 'boolean',
            description: 'Consent to hourly background posture sampling. false when never set.',
          },
          timezone: {
            type: 'string',
            nullable: true,
            example: 'Africa/Lagos',
            description: 'IANA time zone used for the 08:00–22:00 window; null when none is stored.',
          },
        },
      },
      CreateBackofficeUserRequest: fromJoi(createBackofficeUserSchema),
      UpdateBackofficeProfileRequest: fromJoi(updateBackofficeProfileSchema),
      UpdateBackofficeAccessRequest: fromJoi(updateBackofficeAccessSchema),
      BackofficeLoginRequest: fromJoi(backofficeLoginSchema),
      BackofficeChangePasswordRequest: fromJoi(backofficeChangePasswordSchema),
      BackofficeForgotPasswordRequest: fromJoi(backofficeForgotPasswordSchema),
      BackofficeVerifyResetOtpRequest: fromJoi(backofficeVerifyResetOtpSchema),
      BackofficeResetPasswordRequest: fromJoi(backofficeResetPasswordSchema),
      // The app user's own record, as returned by GET /users/me. This is the
      // same shape as the login response's `data` object, minus `token`, so a
      // client can use one mapping for both.
      AppUserProfile: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          username: { type: 'string' },
          email: { type: 'string', format: 'email' },
          firstName: { type: 'string' },
          lastName: { type: 'string' },
          hasPaid: { type: 'boolean' },
          pictureUrl: { type: 'string' },
          fcmToken: { type: 'string' },
          isGoalOn: { type: 'boolean' },
          allowPushNotifications: { type: 'boolean' },
          responseRate: { type: 'number' },
          dateRegistered: { type: 'string', format: 'date-time' },
          lastLoginDateTime: { type: 'string', format: 'date-time' },
          mobileChannel: { type: 'string' },
          prompt: { type: 'integer' },
          notificationCount: { type: 'integer' },
          deleted: { type: 'boolean' },
          currentTargetedAverageNeckAngle: {
            type: 'number',
            description:
              'Taken from the latest goal, matching the login response. Not the denormalized AppUser field returned by the back-office reads.',
          },
        },
      },
      ApiSuccessResponse: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: true },
          message: { type: 'string', example: 'Successful' },
          data: {},
        },
      },
      ApiErrorResponse: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: false },
          message: { type: 'string', example: 'Something went wrong' },
          error: { type: 'string' },
        },
      },
    },
  },
};

const options: swaggerJSDoc.Options = {
  definition,
  // Read only the route tree used by this runtime. Scanning both made stale
  // compiled routes reappear in docs while development tests loaded src.
  apis: process.env.NODE_ENV === 'production' ? ['./dist/routes/*.js'] : ['./src/routes/*.ts'],
};

export const swaggerSpec = swaggerJSDoc(options);
