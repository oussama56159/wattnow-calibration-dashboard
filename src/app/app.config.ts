import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
import { DashboardFieldsLoginProvider, CalibrationLoginProvider, WATTNOW_CALIBRATION_CONFIG } from './wattnow-calibration';
import { environment } from '../environments/environment';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    // Environment-driven dashboard config; the dashboard falls back to its
    // built-in defaults for anything not overridden here.
    { provide: WATTNOW_CALIBRATION_CONFIG, useValue: environment.dashboard },
    // Standalone default: the dashboard shows its own Cognito login fields.
    // A host app replaces this with a provider returning its logged-in user.
    { provide: CalibrationLoginProvider, useClass: DashboardFieldsLoginProvider },
  ]
};
