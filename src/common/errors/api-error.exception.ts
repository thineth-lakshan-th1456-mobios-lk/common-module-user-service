import { HttpException, HttpStatus } from '@nestjs/common';

export interface ApiErrorDetail {
  field?: string;
  code: string;
  message: string;
}

export class ApiErrorException extends HttpException {
  readonly code: string;
  readonly details: ApiErrorDetail[];

  constructor(
    status: HttpStatus,
    code: string,
    message: string,
    details: ApiErrorDetail[] = [],
  ) {
    super({ code, message, details }, status);
    this.code = code;
    this.details = details;
  }
}
