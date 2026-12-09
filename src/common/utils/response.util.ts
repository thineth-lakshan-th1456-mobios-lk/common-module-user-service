import { ResponseMessageMeta } from '../constants/response-messages';
import {
  ApiErrorDetail,
  ApiErrorException,
} from '../errors/api-error.exception';

export function throwApiError(
  meta: ResponseMessageMeta,
  details: ApiErrorDetail[] = [],
): never {
  throw new ApiErrorException(
    meta.statusCode,
    meta.code,
    meta.message,
    details,
  );
}
