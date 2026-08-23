/**
 * Serial number rules for the calibration bench. SNs identify Wattnow
 * analyzers: sn-{family}-{number}, where family is one of the supported
 * hardware families and number has up to 10 digits.
 */
export const SUPPORTED_SN_FAMILIES = ['13', '14', '17', '18'];

export const SN_PATTERN = /^sn-(13|14|17|18)-\d{1,10}$/;

export const MAX_ACTIVE_SNS = 5;

export function normalizeSn(sn: string): string {
  return sn.trim().toLowerCase();
}

/** Returns a format error message, or undefined when the SN format is valid. */
export function snFormatError(sn: string): string | undefined {
  if (SN_PATTERN.test(normalizeSn(sn))) {
    return undefined;
  }

  return 'Use format sn-{family}-{number} (number up to 10 digits). Supported families are 13, 14, 17, and 18.';
}

/** Extracts the SN from a wattnow-v2 data/log topic, or undefined for other topics. */
export function snFromTopic(topic: string, topicRoot = 'wattnow-v2'): string | undefined {
  const escapedRoot = topicRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^${escapedRoot}/(?:data|log)/(sn-(?:13|14|17|18)-\\d+)$`).exec(topic);
  return match?.[1];
}
