import { inject } from '@angular/core';
import { CognitoUserPoolLogin } from '../transport/auth/cognito-credentials.service';

/**
 * Lets a host application hand the dashboard its already-logged-in Cognito
 * user instead of making the operator type username/password into the
 * dashboard. Provide an implementation at bootstrap; when none is provided
 * the dashboard falls back to its built-in login fields.
 */
export abstract class CalibrationLoginProvider {
  abstract getLogin(): CognitoUserPoolLogin | undefined;
}

/** Fallback used when the host app provides no login: show the dashboard's own login fields. */
export class DashboardFieldsLoginProvider extends CalibrationLoginProvider {
  getLogin(): CognitoUserPoolLogin | undefined {
    return undefined;
  }
}

/** Resolves the active login provider (host-provided, else the fields fallback). */
export function injectCalibrationLoginProvider(): CalibrationLoginProvider {
  return inject(CalibrationLoginProvider);
}
