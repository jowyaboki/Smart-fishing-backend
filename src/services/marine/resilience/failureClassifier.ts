import {
  MarineProviderError,
  MarineProviderTimeoutError,
  MarineDataValidationError,
} from '../../../domain/marineModels';
import {
  OpenMeteoAbortError,
  OpenMeteoDataError,
  OpenMeteoHttpError,
  OpenMeteoResponseTooLargeError,
} from '../providers/openMeteoProvider';

export type FailureCategory =
  | 'network_error'
  | 'timeout'
  | 'rate_limit'
  | 'server_error'
  | 'client_error'
  | 'validation_error'
  | 'data_error'
  | 'response_too_large'
  | 'cancelled'
  | 'unknown';

export interface ClassifiedFailure {
  isAvailabilityFailure: boolean;
  category: FailureCategory;
  statusCode?: number;
  retryAfterMs?: number;
  message: string;
}

function extractRetryAfterMs(error: unknown): number | undefined {
  if (error instanceof OpenMeteoHttpError) {
    const value = error.retryAfterMs;
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return undefined;
}

/**
 * Classifies errors into availability failures (which count toward opening the circuit)
 * versus client/validation/data/cancellation errors (which do not trip the circuit).
 */
export function classifyError(error: unknown): ClassifiedFailure {
  if (error instanceof MarineProviderTimeoutError) {
    return {
      isAvailabilityFailure: true,
      category: 'timeout',
      statusCode: 408,
      message: error.message,
    };
  }

  if (error instanceof MarineDataValidationError) {
    return {
      isAvailabilityFailure: false,
      category: 'validation_error',
      statusCode: 400,
      message: error.message,
    };
  }

  if (error instanceof OpenMeteoAbortError) {
    return {
      isAvailabilityFailure: false,
      category: 'cancelled',
      statusCode: undefined,
      message: error.message,
    };
  }

  // Must precede MarineProviderError because OpenMeteoDataError extends it
  if (error instanceof OpenMeteoDataError) {
    return {
      isAvailabilityFailure: false,
      category: 'data_error',
      statusCode: undefined,
      message: error.message,
    };
  }

  // Must precede MarineProviderError so oversized responses are distinct from network/JSON errors
  if (error instanceof OpenMeteoResponseTooLargeError) {
    return {
      isAvailabilityFailure: true,
      category: 'response_too_large',
      statusCode: undefined,
      message: error.message,
    };
  }

  if (error instanceof MarineProviderError) {
    const status = error.statusCode;
    const retryAfterMs = extractRetryAfterMs(error);

    // HTTP 408 Request Timeout - upstream availability issue
    if (status === 408) {
      return {
        isAvailabilityFailure: true,
        category: 'timeout',
        statusCode: 408,
        message: error.message,
      };
    }

    // HTTP 429 Rate Limit - upstream quota or throttling is an availability issue
    if (status === 429) {
      return {
        isAvailabilityFailure: true,
        category: 'rate_limit',
        statusCode: 429,
        retryAfterMs,
        message: error.message,
      };
    }

    // HTTP 5xx Server Errors (500, 502, 503, 504) - upstream outage
    if (status && status >= 500 && status < 600) {
      return {
        isAvailabilityFailure: true,
        category: 'server_error',
        statusCode: status,
        retryAfterMs,
        message: error.message,
      };
    }

    // HTTP 4xx Client Errors (except 408 / 429) - invalid query/parameters, not upstream outage
    if (status && status >= 400 && status < 500) {
      return {
        isAvailabilityFailure: false,
        category: 'client_error',
        statusCode: status,
        message: error.message,
      };
    }

    // Network / Socket error without HTTP status code
    return {
      isAvailabilityFailure: true,
      category: 'network_error',
      statusCode: undefined,
      message: error.message,
    };
  }

  const err = error as { name?: string; message?: string } | null | undefined;
  if (err?.name === 'TimeoutError') {
    return {
      isAvailabilityFailure: true,
      category: 'timeout',
      statusCode: 408,
      message: err.message || 'Operation timed out',
    };
  }

  if (err?.name === 'AbortError') {
    return {
      isAvailabilityFailure: false,
      category: 'cancelled',
      statusCode: undefined,
      message: err.message || 'Operation was cancelled',
    };
  }

  return {
    isAvailabilityFailure: true,
    category: 'unknown',
    statusCode: undefined,
    message: err?.message || String(error),
  };
}
